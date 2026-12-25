import { CryptoBox } from '../crypto';
import { ensureSchema } from '../db';
import { SubrequestBudget } from '../oci';
import { sanitizeJobResult } from '../services/jobsvc';
import { RESCUE_STEP_MIN_BUDGET, advanceRescueJob } from '../services/rescuesvc';
import type { Env } from '../types/env';

const LEGACY_RESCUE_JOBS_KEY = 'pending_rescue_jobs';
export const RESCUE_KEY_PREFIX = 'rescue:';
export const MAX_SSE_CONNECTIONS = 200;
export const MAX_SSE_LIFETIME_MS = 55_000;

function sanitizeBroadcastPayload(raw: string): { eventType: string; payload: string } {
  let eventType = 'message';
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (typeof parsed.type === 'string' && parsed.type) eventType = parsed.type;
      let changed = false;
      const topSanitized = sanitizeJobResult(parsed) as Record<string, unknown>;
      if (topSanitized !== parsed) changed = true;
      if (topSanitized.data && typeof topSanitized.data === 'object' && !Array.isArray(topSanitized.data)) {
        const dataObj = sanitizeJobResult(topSanitized.data) as Record<string, unknown>;
        if (dataObj !== topSanitized.data) {
          topSanitized.data = dataObj;
          changed = true;
        }
        if (dataObj.result !== undefined) {
          const resSanitized = sanitizeJobResult(dataObj.result);
          if (resSanitized !== dataObj.result) {
            topSanitized.data = { ...dataObj, result: resSanitized };
            changed = true;
          }
        }
      }
      return { eventType, payload: changed ? JSON.stringify(topSanitized) : raw };
    }
  } catch {
    // plain text payload
  }
  return { eventType, payload: raw };
}

/**
 * EventHub SQLite Durable Object：
 * 1. 使用 Cloudflare WebSocket Hibernation API（无活跃消息时零空闲 GB-s 费用）；
 * 2. 支持 /broadcast 广播至全部 WebSocket 与受控 SSE 流（上线 200 连接 + 55s 最大单流生命周期防止僵尸驻留阻塞 DO 休眠）；
 * 3. 支持 /schedule-rescue 按单键 `rescue:<jobId>` 存储 9 步自动救砖调度，彻底消除并发读改写覆盖丢任务。
 */
export class EventHub {
  private readonly ctx: DurableObjectState;
  readonly env: Env;
  private readonly sseControllers = new Map<
    ReadableStreamDefaultController<Uint8Array>,
    ReturnType<typeof setTimeout>
  >();
  private readonly encoder = new TextEncoder();

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }

  private closeSseController(ctrl: ReadableStreamDefaultController<Uint8Array>): void {
    const timer = this.sseControllers.get(ctrl);
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    this.sseControllers.delete(ctrl);
    try {
      ctrl.close();
    } catch {
      // stream already closed or errored
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // WebSocket Hibernation 升级（无论来自 /api/events 透传还是内部路径）
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    // 广播事件到全部 WebSocket 与 SSE 订阅者（兜底剥离敏感密码字段）
    if (url.pathname === '/broadcast' && request.method === 'POST') {
      const raw = await request.text();
      const { eventType, payload } = sanitizeBroadcastPayload(raw);
      this.broadcast(eventType, payload);
      return Response.json({
        ok: true,
        delivered: this.ctx.getWebSockets().length + this.sseControllers.size,
      });
    }

    // SSE 实时事件流（上限 200 连接 + 55s 温和关闭释放僵尸允许 DO 休眠，EventSource 会自动重连）
    if (url.pathname === '/events' && request.method === 'GET') {
      while (this.sseControllers.size >= MAX_SSE_CONNECTIONS) {
        const oldest = this.sseControllers.keys().next().value;
        if (!oldest) break;
        this.closeSseController(oldest);
      }

      const encoder = this.encoder;
      let ctrlRef: ReadableStreamDefaultController<Uint8Array> | null = null;
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => {
          ctrlRef = controller;
          const timer = setTimeout(() => {
            try {
              controller.enqueue(
                encoder.encode('event: rollover\ndata: {"reason":"lifecycle"}\n\n'),
              );
            } catch {
              // stream already closed or errored
            }
            this.closeSseController(controller);
          }, MAX_SSE_LIFETIME_MS);
          this.sseControllers.set(controller, timer);
          controller.enqueue(encoder.encode(': connected\n\n'));
        },
        cancel: () => {
          if (ctrlRef) {
            const timer = this.sseControllers.get(ctrlRef);
            if (timer !== undefined) clearTimeout(timer);
            this.sseControllers.delete(ctrlRef);
          }
        },
      });
      return new Response(stream, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        },
      });
    }

    // 按单键 `rescue:<jobId>` 注册 9 步自动救砖 Alarm 调度，消除并发读-改-写覆写丢任务
    if (url.pathname === '/schedule-rescue' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        jobId?: string;
        delayMs?: number;
      };
      const jobId = body.jobId?.trim();
      if (!jobId) {
        return Response.json({ ok: false, error: 'missing jobId' }, { status: 400 });
      }
      const delayMs = Math.min(Math.max(Number(body.delayMs ?? 15_000), 1_000), 120_000);
      await this.ctx.storage.put(`${RESCUE_KEY_PREFIX}${jobId}`, {
        jobId,
        scheduledAt: Date.now(),
      });
      const existingAlarm = await this.ctx.storage.getAlarm();
      const targetAt = Date.now() + delayMs;
      if (!existingAlarm || existingAlarm > targetAt) {
        await this.ctx.storage.setAlarm(targetAt);
      }
      const allPending = await this.ctx.storage.list({ prefix: RESCUE_KEY_PREFIX });
      return Response.json({ ok: true, scheduled: jobId, pendingCount: allPending.size });
    }

    return Response.json({
      ok: true,
      service: 'EventHub',
      connections: this.ctx.getWebSockets().length,
      sseConnections: this.sseControllers.size,
    });
  }

  /**
   * DO Alarm 回调：按单键 `rescue:<jobId>` 推进排队中的 9 步救砖作业，仅删除已完成键，绝不覆盖并发新增任务。
   */
  async alarm(): Promise<void> {
    if (!this.env.DB) return;

    // 兼容迁移旧版数组键（若升级前遗留）
    const legacy = await this.ctx.storage.get<string[]>(LEGACY_RESCUE_JOBS_KEY);
    if (Array.isArray(legacy) && legacy.length > 0) {
      for (const id of legacy) {
        if (typeof id === 'string' && id.trim()) {
          await this.ctx.storage.put(`${RESCUE_KEY_PREFIX}${id.trim()}`, {
            jobId: id.trim(),
            scheduledAt: Date.now(),
          });
        }
      }
      await this.ctx.storage.delete(LEGACY_RESCUE_JOBS_KEY);
    }

    const entries = await this.ctx.storage.list<{ jobId?: string }>({ prefix: RESCUE_KEY_PREFIX });
    if (entries.size === 0) return;

    await ensureSchema(this.env.DB);
    const box = await CryptoBox.resolve(this.env, this.env.DB);
    const budget = new SubrequestBudget(25);

    for (const [key, val] of entries.entries()) {
      const jobId = val?.jobId?.trim() || key.slice(RESCUE_KEY_PREFIX.length);
      if (!jobId) {
        await this.ctx.storage.delete(key);
        continue;
      }
      if (!budget.canSpend(RESCUE_STEP_MIN_BUDGET)) {
        break;
      }
      try {
        const res = await advanceRescueJob(this.env, box, jobId, budget, {
          onBroadcast: (ev) => this.broadcastLocal(ev),
        });
        if (res.done) {
          await this.ctx.storage.delete(key);
        }
      } catch {
        // 保留单键待下一轮 Alarm 或每分钟 Cron 继续推进
      }
    }

    // 重新检查当前仍存留的任务键（自动包含本轮期间并发新增的 rescue:<jobId>）
    const remaining = await this.ctx.storage.list({ prefix: RESCUE_KEY_PREFIX, limit: 1 });
    if (remaining.size > 0) {
      await this.ctx.storage.setAlarm(Date.now() + 15_000);
    }
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (message === 'ping') {
      ws.send('pong');
    }
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    const safeCode =
      Number.isInteger(code) &&
      code >= 1000 &&
      code <= 4999 &&
      code !== 1005 &&
      code !== 1006 &&
      code !== 1015
        ? code
        : 1000;
    try {
      ws.close(safeCode, reason || '');
    } catch {
      // 忽略对端已断开或运行时已关闭导致的异常
    }
  }

  broadcastLocal(event: Record<string, unknown>): void {
    const { eventType, payload } = sanitizeBroadcastPayload(JSON.stringify(event));
    this.broadcast(eventType, payload);
  }

  broadcast(eventType: string, message: string): void {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(message);
      } catch {
        // Ignore stale sockets; Hibernation runtime cleans them up.
      }
    }
    if (this.sseControllers.size > 0) {
      const sseFrame = this.encoder.encode(`event: ${eventType}\ndata: ${message}\n\n`);
      for (const ctrl of Array.from(this.sseControllers.keys())) {
        try {
          ctrl.enqueue(sseFrame);
        } catch {
          this.closeSseController(ctrl);
        }
      }
    }
  }
}
