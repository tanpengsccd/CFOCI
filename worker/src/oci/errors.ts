export type OciErrorClass =
  | 'Unknown'
  | 'OutOfCapacity'
  | 'Throttled'
  | 'QuotaExceeded'
  | 'AuthFailed'
  | 'NotAuthorized'
  | 'Conflict'
  | 'BadRequest'
  | 'Transient';

interface ClassPolicy {
  retryable: boolean;
  minBackoffMs: number;
  accountFatal: boolean;
  advice: string;
}

const CLASS_POLICIES: Record<OciErrorClass, ClassPolicy> = {
  Unknown: {
    retryable: false,
    minBackoffMs: 0,
    accountFatal: false,
    advice: '请结合原始错误码与 opc-request-id 排查详情。',
  },
  OutOfCapacity: {
    retryable: false,
    minBackoffMs: 30_000,
    accountFatal: false,
    advice: '目标可用域暂时无宿主机容量，请稍后重试或切换可用域。',
  },
  Throttled: {
    retryable: true,
    minBackoffMs: 1_500,
    accountFatal: false,
    advice: '触发 OCI 速率限制（429），建议降低轮询频率或等待后重试。',
  },
  QuotaExceeded: {
    retryable: false,
    minBackoffMs: 0,
    accountFatal: false,
    advice: '服务配额或免费额度已满，请先释放资源或申请提升限额。',
  },
  AuthFailed: {
    retryable: false,
    minBackoffMs: 0,
    accountFatal: true,
    advice: '签名认证失败：请检查 API 私钥与指纹是否匹配、用户是否有效及系统时间同步。',
  },
  NotAuthorized: {
    retryable: false,
    minBackoffMs: 0,
    accountFatal: false,
    advice: '无权访问或资源不存在（NotAuthorizedOrNotFound），请核对 IAM 策略或区间配置。',
  },
  Conflict: {
    retryable: true,
    minBackoffMs: 800,
    accountFatal: false,
    advice: '资源当前状态冲突（如正在启动/停止或 ETag 过期），请稍后重试。',
  },
  BadRequest: {
    retryable: false,
    minBackoffMs: 0,
    accountFatal: false,
    advice: '请求参数有误，请检查规格、区间或网络配置。',
  },
  Transient: {
    retryable: true,
    minBackoffMs: 600,
    accountFatal: false,
    advice: 'OCI 服务端或网络瞬时抖动，可稍后自动重试。',
  },
};

function mentionsCapacity(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes('out of host capacity') ||
    m.includes('out of capacity') ||
    m.includes('insufficient capacity') ||
    m.includes('capacity is not available')
  );
}

export function classifyOciError(status: number, code: string, message: string): OciErrorClass {
  switch (code) {
    case 'TooManyRequests':
      return 'Throttled';
    case 'LimitExceeded':
    case 'QuotaExceeded':
      return 'QuotaExceeded';
    case 'NotAuthenticated':
    case 'InvalidAuthorization':
    case 'SignatureDoesNotMatch':
      return 'AuthFailed';
    case 'NotAuthorizedOrNotFound':
    case 'NotAuthorized':
    case 'NotFound':
      return 'NotAuthorized';
    case 'IncorrectState':
    case 'Conflict':
    case 'InvalidatedRetryToken':
      return 'Conflict';
    case 'InvalidParameter':
    case 'MissingParameter':
    case 'CannotParseRequest':
    case 'UnsupportedMediaType':
      return 'BadRequest';
    case 'ServiceUnavailable':
      return 'Transient';
    case 'OutOfCapacity':
    case 'OutOfHostCapacity':
      return 'OutOfCapacity';
  }

  switch (status) {
    case 429:
      return 'Throttled';
    case 401:
      return 'AuthFailed';
    case 403:
    case 404:
      return 'NotAuthorized';
    case 409:
      return 'Conflict';
    case 400:
    case 422:
      return 'BadRequest';
    case 502:
    case 503:
    case 504:
      return 'Transient';
    case 500:
      return mentionsCapacity(message) ? 'OutOfCapacity' : 'Transient';
    default:
      if (status >= 500) {
        return 'Transient';
      }
      return 'Unknown';
  }
}

export interface OciApiErrorParams {
  status: number;
  code: string;
  message: string;
  opcRequestId?: string;
  retryAfterMs?: number;
  method?: string;
  url?: string;
  errorClass?: OciErrorClass;
  cause?: unknown;
}

export class OciApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly rawMessage: string;
  readonly opcRequestId: string;
  readonly errorClass: OciErrorClass;
  readonly retryAfterMs: number;
  readonly method: string;
  readonly url: string;
  readonly retryable: boolean;
  readonly accountFatal: boolean;
  readonly advice: string;

  constructor(params: OciApiErrorParams) {
    const errorClass = params.errorClass ?? classifyOciError(params.status, params.code, params.message);
    const codeLabel = params.code || `HTTP${params.status}`;
    super(`oci: ${codeLabel} ${params.status} ${errorClass}: ${params.message}`);
    this.name = 'OciApiError';
    this.status = params.status;
    this.code = params.code;
    this.rawMessage = params.message;
    this.opcRequestId = params.opcRequestId ?? '';
    this.errorClass = errorClass;
    this.retryAfterMs = params.retryAfterMs ?? 0;
    this.method = params.method ?? '';
    this.url = params.url ?? '';
    const policy = CLASS_POLICIES[errorClass];
    this.retryable = policy.retryable;
    this.accountFatal = policy.accountFatal;
    this.advice = policy.advice;
    if (params.cause !== undefined) {
      this.cause = params.cause;
    }
  }

  backoffMs(): number {
    if (this.retryAfterMs > 0) {
      return this.retryAfterMs;
    }
    return CLASS_POLICIES[this.errorClass].minBackoffMs;
  }
}

export class OciSubrequestBudgetError extends Error {
  readonly used: number;
  readonly budget: number;
  constructor(used: number, budget: number) {
    super(`oci: 子请求预算已耗尽（used=${used}, budget=${budget}）`);
    this.name = 'OciSubrequestBudgetError';
    this.used = used;
    this.budget = budget;
  }
}

export function isOciApiError(err: unknown): err is OciApiError {
  return err instanceof OciApiError;
}

export function isRetryableOciError(err: unknown): boolean {
  if (err instanceof OciSubrequestBudgetError) {
    return false;
  }
  if (err instanceof OciApiError) {
    return err.retryable;
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return false;
  }
  return false;
}
