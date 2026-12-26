import { randomHex, utf8Encode } from '../crypto/tokens';
import {
  normalizeRegion,
  resolveEndpoint,
  validateOracleIdentityDomainUrl,
  type OciService,
} from './endpoints';
import {
  OciApiError,
  OciSubrequestBudgetError,
  isRetryableOciError,
} from './errors';
import { methodHasBody, OciSigner, type OciCredentials } from './signer';

export const OCI_USER_AGENT = 'CFOCI/2.0 (+https://github.com/tanpengsccd/CFOCI)';
const DEFAULT_TIMEOUT_MS = 25_000;
const DEFAULT_MAX_RETRIES = 2;
const MAX_BACKOFF_MS = 4_000;

export class SubrequestBudget {
  private used = 0;
  readonly limit: number;

  constructor(limit: number) {
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new RangeError(`SubrequestBudget: limit 必须为正整数，实际为 ${limit}`);
    }
    this.limit = limit;
  }

  get consumed(): number {
    return this.used;
  }

  get remaining(): number {
    return Math.max(0, this.limit - this.used);
  }

  canSpend(cost = 1): boolean {
    return this.used + cost <= this.limit;
  }

  consume(cost = 1): void {
    if (this.used + cost > this.limit) {
      throw new OciSubrequestBudgetError(this.used + cost, this.limit);
    }
    this.used += cost;
  }
}

export class ConcurrencySemaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  readonly limit: number;

  constructor(limit: number) {
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new RangeError(`ConcurrencySemaphore: limit 必须为正整数，实际为 ${limit}`);
    }
    this.limit = limit;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    } else {
      this.active++;
    }
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) {
        // FIFO 许可直接移交给队首等待者，不递减 active，杜绝微任务间隙新请求插队击穿并发上限
        next();
      } else {
        this.active--;
      }
    }
  }
}

export interface OciClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  subrequestBudget?: SubrequestBudget;
  maxConcurrency?: number;
  semaphore?: ConcurrencySemaphore;
  signal?: AbortSignal;
  skipOfflineValidation?: boolean;
  nowFn?: () => Date;
}

export interface OciRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  service?: OciService;
  path: string;
  region?: string;
  /** Identity Domains 绝对地址（自动校验属于 *.identity.oraclecloud.com 等白名单域名） */
  baseUrl?: string;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  body?: unknown;
  retryToken?: string;
  noConflictRetry?: boolean;
  noThrottleRetry?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface OciResponse<T> {
  data: T;
  status: number;
  opcRequestId: string;
  opcWorkRequestId: string;
  nextPage: string;
  etag: string;
}

function parseRetryAfterMs(headerVal: string | null): number {
  if (!headerVal) {
    return 0;
  }
  const trimmed = headerVal.trim();
  const secs = Number(trimmed);
  if (Number.isFinite(secs) && secs > 0) {
    return Math.round(secs * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? delta : 0;
  }
  return 0;
}

function buildQueryString(query?: Record<string, string | number | boolean | undefined>): string {
  if (!query) {
    return '';
  }
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== '') {
      params.set(k, String(v));
    }
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class OciClient {
  readonly signer: OciSigner;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly budget?: SubrequestBudget;
  private readonly semaphore?: ConcurrencySemaphore;
  private readonly signal?: AbortSignal;

  constructor(creds: OciCredentials, options: OciClientOptions = {}) {
    this.signer = new OciSigner(creds, options.nowFn);
    if (!options.skipOfflineValidation) {
      this.signer.validateOffline();
    }
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.budget = options.subrequestBudget;
    this.semaphore =
      options.semaphore ??
      (options.maxConcurrency ? new ConcurrencySemaphore(options.maxConcurrency) : undefined);
    this.signal = options.signal;
  }

  get tenancyOcid(): string {
    return this.signer.creds.tenancyOcid;
  }

  get userOcid(): string {
    return this.signer.creds.userOcid;
  }

  get defaultRegion(): string {
    return this.signer.creds.region;
  }

  get subrequestBudget(): SubrequestBudget | undefined {
    return this.budget;
  }

  /**
   * 派生共享签名与配置但绑定独立子请求预算的轻量子客户端（如 permsvc 体检预算隔离）。
   */
  withSubrequestBudget(budget: SubrequestBudget, maxRetries = 0): OciClient {
    return new OciClient(this.signer.creds, {
      fetchImpl: this.fetchImpl,
      timeoutMs: this.timeoutMs,
      maxRetries,
      subrequestBudget: budget,
      semaphore: this.semaphore,
      signal: this.signal,
      skipOfflineValidation: true,
    });
  }

  /**
   * 派生共享同一并发信号量与预算、但调整单步超时/重试/并发/取消信号策略的子客户端（如配额独立 7s 超时）。
   */
  withOptions(opts: {
    timeoutMs?: number;
    maxRetries?: number;
    subrequestBudget?: SubrequestBudget;
    maxConcurrency?: number;
    signal?: AbortSignal;
  }): OciClient {
    const semaphore =
      this.semaphore ??
      (opts.maxConcurrency ? new ConcurrencySemaphore(opts.maxConcurrency) : undefined);
    return new OciClient(this.signer.creds, {
      fetchImpl: this.fetchImpl,
      timeoutMs: opts.timeoutMs ?? this.timeoutMs,
      maxRetries: opts.maxRetries ?? this.maxRetries,
      subrequestBudget: opts.subrequestBudget ?? this.budget,
      semaphore,
      signal: opts.signal ?? this.signal,
      skipOfflineValidation: true,
    });
  }

  resolveRegion(region?: string): string {
    const raw = region?.trim() || this.defaultRegion;
    const normalized = normalizeRegion(raw);
    if (!normalized) {
      throw new Error(`oci: 无效区域 "${raw}"`);
    }
    return normalized;
  }

  private buildTargetUrl(req: OciRequest): string {
    const qs = buildQueryString(req.query);
    if (req.baseUrl) {
      const base = validateOracleIdentityDomainUrl(req.baseUrl);
      return `${base}${req.path}${qs}`;
    }
    if (!req.service) {
      throw new Error('oci: 请求必须提供 service 或 baseUrl');
    }
    const region = this.resolveRegion(req.region);
    const endpoint = resolveEndpoint(req.service, region);
    return `${endpoint}/${req.service.version}${req.path}${qs}`;
  }

  async request<T = unknown>(req: OciRequest): Promise<OciResponse<T>> {
    const targetUrl = this.buildTargetUrl(req);
    const hasBody = methodHasBody(req.method);
    const bodyBytes =
      req.body !== undefined && req.body !== null
        ? utf8Encode(JSON.stringify(req.body))
        : hasBody
          ? new Uint8Array(0)
          : null;
    const retryToken = hasBody ? req.retryToken ?? randomHex(16) : '';

    for (let attempt = 0; ; attempt++) {
      try {
        const exec = () => this.executeOnce<T>(req, targetUrl, bodyBytes, retryToken);
        return await (this.semaphore ? this.semaphore.run(exec) : exec());
      } catch (err) {
        if (this.signal?.aborted || req.signal?.aborted) {
          throw err;
        }
        if (attempt >= this.maxRetries || !isRetryableOciError(err)) {
          throw err;
        }
        if (err instanceof OciApiError) {
          if (req.noConflictRetry && err.errorClass === 'Conflict') {
            throw err;
          }
          if (req.noThrottleRetry && err.errorClass === 'Throttled') {
            throw err;
          }
          const delay = Math.min(err.backoffMs() * (1 << attempt), MAX_BACKOFF_MS);
          if (delay > 0) {
            await sleep(delay);
          }
        } else {
          await sleep(Math.min(500 * (1 << attempt), MAX_BACKOFF_MS));
        }
      }
    }
  }

  private async executeOnce<T>(
    req: OciRequest,
    targetUrl: string,
    bodyBytes: Uint8Array | null,
    retryToken: string,
  ): Promise<OciResponse<T>> {
    const externalSignals = [this.signal, req.signal].filter(
      (s): s is AbortSignal => Boolean(s),
    );
    if (externalSignals.some((s) => s.aborted)) {
      const abortErr = new Error('OCI request aborted by caller signal');
      abortErr.name = 'AbortError';
      throw new OciApiError({
        status: 0,
        code: 'Timeout',
        message: abortErr.message,
        errorClass: 'Unknown',
        method: req.method,
        url: targetUrl,
        cause: abortErr,
      });
    }

    if (this.budget) {
      this.budget.consume(1);
    }

    const extraHeaders: Record<string, string> = {
      accept: 'application/json',
      'user-agent': OCI_USER_AGENT,
      ...(req.headers ?? {}),
    };
    if (retryToken) {
      extraHeaders['opc-retry-token'] = retryToken;
    }

    const signed = await this.signer.signRequest({
      method: req.method,
      url: targetUrl,
      body: bodyBytes,
      extraHeaders,
    });

    // Cloudflare Workers / Undici fetch 自动计算 content-length，不透传可能被拒绝的伪头。
    const fetchHeaders = new Headers();
    for (const [k, v] of Object.entries(signed.headers)) {
      const lower = k.toLowerCase();
      if (lower === 'host' || lower === 'content-length') {
        continue;
      }
      fetchHeaders.set(k, v);
    }

    const timeout = req.timeoutMs ?? this.timeoutMs;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let externallyAborted = false;
    let rejectAbort!: (err: Error) => void;
    const abortPromise = new Promise<never>((_, reject) => {
      rejectAbort = reject;
    });
    abortPromise.catch(() => undefined);

    const triggerAbort = (reason: 'timeout' | 'external') => {
      if (reason === 'timeout') timedOut = true;
      else externallyAborted = true;
      if (!controller.signal.aborted) {
        controller.abort();
      }
      const abortErr = new Error(
        reason === 'timeout'
          ? `OCI request timed out after ${timeout}ms`
          : 'OCI request aborted by caller signal',
      );
      abortErr.name = 'AbortError';
      rejectAbort(abortErr);
    };

    const onExternalAbort = () => triggerAbort('external');
    for (const sig of externalSignals) {
      if (sig.aborted) {
        triggerAbort('external');
        break;
      }
      sig.addEventListener('abort', onExternalAbort, { once: true });
    }

    if (!externallyAborted) {
      timer = setTimeout(() => triggerAbort('timeout'), timeout);
    }

    let resp: Response | undefined;
    let rawText: string;
    try {
      resp = await Promise.race([
        this.fetchImpl(targetUrl, {
          method: req.method,
          headers: fetchHeaders,
          body: bodyBytes !== null ? (bodyBytes as unknown as BodyInit) : undefined,
          signal: controller.signal,
        }),
        abortPromise,
      ]);
      // 将 resp.text() 读体全程纳入同一定时与取消作用域，防止慢体/网络黑洞挂死信号量
      rawText = await Promise.race([resp.text(), abortPromise]);
    } catch (err) {
      if (resp?.body) {
        try {
          void resp.body.cancel().catch(() => undefined);
        } catch {
          // ignore locked/closed stream cancel errors
        }
      }
      const isAbort =
        timedOut || externallyAborted || (err instanceof Error && err.name === 'AbortError');
      throw new OciApiError({
        status: 0,
        code: isAbort ? 'Timeout' : 'NetworkError',
        message: err instanceof Error ? err.message : String(err),
        errorClass: isAbort ? 'Unknown' : 'Transient',
        method: req.method,
        url: targetUrl,
        cause: err,
      });
    } finally {
      clearTimeout(timer);
      for (const sig of externalSignals) {
        sig.removeEventListener('abort', onExternalAbort);
      }
    }

    const opcRequestId = resp.headers.get('opc-request-id') ?? '';
    const opcWorkRequestId = resp.headers.get('opc-work-request-id') ?? '';
    const nextPage = resp.headers.get('opc-next-page') ?? '';
    const etag = resp.headers.get('etag') ?? '';

    if (resp.status >= 400) {
      let code = '';
      let message = '';
      try {
        const parsed = JSON.parse(rawText) as { code?: string; message?: string };
        code = parsed.code ?? '';
        message = parsed.message ?? '';
      } catch {
        // non-JSON gateway error
      }
      if (!message) {
        message = rawText.trim() || resp.statusText || `HTTP ${resp.status}`;
      }
      throw new OciApiError({
        status: resp.status,
        code,
        message,
        opcRequestId,
        retryAfterMs: parseRetryAfterMs(resp.headers.get('retry-after')),
        method: req.method,
        url: targetUrl,
      });
    }

    let data: T;
    if (rawText.trim().length === 0) {
      data = undefined as T;
    } else {
      try {
        data = JSON.parse(rawText) as T;
      } catch (err) {
        throw new Error(
          `oci: 解析响应 JSON 失败 (${req.method} ${req.path}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return {
      data,
      status: resp.status,
      opcRequestId,
      opcWorkRequestId,
      nextPage,
      etag,
    };
  }

  /**
   * 自动跟随 `opc-next-page` 拉取全部分页结果。
   */
  async listPages<T>(
    req: OciRequest,
    options: {
      maxPages?: number;
      throwOnMaxPages?: boolean;
      extractItems?: (data: unknown) => T[];
    } = {},
  ): Promise<T[]> {
    const maxPages = Math.max(1, Math.trunc(options.maxPages ?? 20));
    const throwOnMaxPages = options.throwOnMaxPages ?? true;
    const extract =
      options.extractItems ??
      ((data: unknown): T[] => {
        if (Array.isArray(data)) {
          return data as T[];
        }
        if (data && typeof data === 'object' && Array.isArray((data as { items?: unknown }).items)) {
          return (data as { items: T[] }).items;
        }
        return [];
      });

    const all: T[] = [];
    let pageToken: string | undefined;

    for (let page = 0; page < maxPages; page++) {
      const resp = await this.request<unknown>({
        ...req,
        query: {
          ...(req.query ?? {}),
          ...(pageToken ? { page: pageToken } : {}),
        },
      });
      all.push(...extract(resp.data));
      if (!resp.nextPage) {
        return all;
      }
      pageToken = resp.nextPage;
    }

    if (!throwOnMaxPages) {
      return all;
    }

    throw new Error(`oci: 分页超过上限 (${maxPages} 页): ${req.path}`);
  }
}
