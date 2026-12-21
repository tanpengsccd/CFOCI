import { CryptoBox } from '../crypto';
import { ensureSchema } from '../db';
import { SubrequestBudget } from '../oci';
import { advanceRescueJob } from '../services/rescuesvc';
import type { Env } from '../types/env';

const STORAGE_RESCUE_JOBS_KEY = 'pending_rescue_jobs';
const MAX_RECENT_EVENTS = 50;

/**
 * EventHub SQLite Durable Object：
 * 1. 使用 Cloudflare WebSocket Hibernation API（无活跃消息时零空闲 GB-s 费用）；
 * 2. 支持 /broadcast 广播至全部 WebSocket 与活跃 SSE 流，并缓存最近事件用于重连首包；
 * 3. 支持 /schedule-rescue 注册 9 步自动救砖状态机作业，通过 DO Alarm 步进推进（每轮 1–2 步即落盘）。
 */
export class EventHub {
  private readonly ctx: DurableObjectState;
  readonly env: Env;
  private readonly sseControllers = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private readonly recentEvents: Array<{ type: string; payload: string }> = [];
  private readonly encoder = new TextEncoder();

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // WebSocket Hibernation 升级
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    // 广播事件到全部 WebSocket 与 SSE 订阅者
    if (url.pathname === '/broadcast' && request.method === 'POST') {
      const payload = await request.text();
      let eventType = 'message';
      try {
        const parsed = JSON.parse(payload) as { type?: string };
        if (parsed.type) eventType = parsed.type;
      } catch {
        // plain text payload
      }
      this.recordRecent(eventType, payload);
      this.broadcast(eventType, payload);
      return Response.json({
        ok: true,
        delivered: this.ctx.getWebSockets().length + this.sseControllers.size,
      });
    }

    // SSE 实时事件流（供 GET /api/events 代理或直接连接）
    if (url.pathname === '/events' && request.method === 'GET') {
      const encoder = this.encoder;
      const controllers = this.sseControllers;
      let ctrlRef: ReadableStreamDefaultController<Uint8Array> | null = null;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          ctrlRef = controller;
          controllers.add(controller);
          controller.enqueue(encoder.encode(': connected\n\n'));
        },
        cancel() {
          if (ctrlRef) controllers.delete(ctrlRef);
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

    // 注册 9 步自动救砖 Alarm 调度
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
      const pending = (await this.ctx.storage.get<string[]>(STORAGE_RESCUE_JOBS_KEY)) ?? [];
      if (!pending.includes(jobId)) {
        pending.push(jobId);
        await this.ctx.storage.put(STORAGE_RESCUE_JOBS_KEY, pending);
      }
      const existingAlarm = await this.ctx.storage.getAlarm();
      const targetAt = Date.now() + delayMs;
      if (!existingAlarm || existingAlarm > targetAt) {
        await this.ctx.storage.setAlarm(targetAt);
      }
      return Response.json({ ok: true, scheduled: jobId, pendingCount: pending.length });
    }

    return Response.json({
      ok: true,
      service: 'EventHub',
      connections: this.ctx.getWebSockets().length,
      sseConnections: this.sseControllers.size,
      recentCount: this.recentEvents.length,
    });
  }

  /**
   * DO Alarm 回调：分步推进所有排队中的 9 步自动救砖状态机，单轮严控子请求预算。
   */
  async alarm(): Promise<void> {
    if (!this.env.DB) return;
    const pending = (await this.ctx.storage.get<string[]>(STORAGE_RESCUE_JOBS_KEY)) ?? [];
    if (pending.length === 0) return;

    await ensureSchema(this.env.DB);
    const box = await CryptoBox.resolve(this.env, this.env.DB);
    const budget = new SubrequestBudget(25);
    const remaining: string[] = [];

    for (const jobId of pending) {
      if (!budget.canSpend(3)) {
        remaining.push(jobId);
        continue;
      }
      try {
        const res = await advanceRescueJob(this.env, box, jobId, budget);
        if (!res.done) {
          remaining.push(jobId);
        }
      } catch {
        // 保留待重试，下一轮 Alarm 或每分钟 Cron 继续推进
        remaining.push(jobId);
      }
    }

    await this.ctx.storage.put(STORAGE_RESCUE_JOBS_KEY, remaining);
    if (remaining.length > 0) {
      await this.ctx.storage.setAlarm(Date.now() + 15_000);
    }
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (message === 'ping') {
      ws.send('pong');
    }
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    ws.close(code, reason);
  }

  private recordRecent(type: string, payload: string): void {
    this.recentEvents.push({ type, payload });
    if (this.recentEvents.length > MAX_RECENT_EVENTS) {
      this.recentEvents.shift();
    }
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
      for (const ctrl of Array.from(this.sseControllers)) {
        try {
          ctrl.enqueue(sseFrame);
        } catch {
          this.sseControllers.delete(ctrl);
        }
      }
    }
  }
}
