/**
 * 运行时外部依赖注入点（生产默认使用原生 globalThis.fetch 与官方端点；测试可按需覆盖以隔离外网）。
 */

export interface WorkspaceTimeoutOverrides {
  coreMs?: number;
  quotaMs?: number;
  monitoringMs?: number;
  regionStaggerMs?: number;
  overallMs?: number;
}

export interface OpsRuntimeOverrides {
  fetchImpl?: typeof fetch;
  cfBaseUrl?: string;
  tgApiBaseUrl?: string;
  ociCidrsUrl?: string;
  nowMs?: () => number;
  workspaceTimeouts?: WorkspaceTimeoutOverrides;
  ipv6PollDelayMs?: number;
}

let overrides: OpsRuntimeOverrides = {};

export function setOpsRuntimeOverrides(next: OpsRuntimeOverrides): void {
  overrides = { ...next };
}

export function resetOpsRuntimeOverrides(): void {
  overrides = {};
}

export function getRuntimeFetch(): typeof fetch {
  return overrides.fetchImpl ?? globalThis.fetch.bind(globalThis);
}

export function getRuntimeCfBaseUrl(): string {
  return overrides.cfBaseUrl ?? 'https://api.cloudflare.com/client/v4';
}

export function getRuntimeTgApiBaseUrl(): string {
  return overrides.tgApiBaseUrl ?? 'https://api.telegram.org';
}

export function getRuntimeOciCidrsUrl(): string {
  return overrides.ociCidrsUrl ?? 'https://docs.oracle.com/en-us/iaas/tools/public_ip_ranges.json';
}

export function getRuntimeWorkspaceTimeouts(): WorkspaceTimeoutOverrides | undefined {
  return overrides.workspaceTimeouts;
}

export function getRuntimeIpv6PollDelayMs(): number | undefined {
  return overrides.ipv6PollDelayMs;
}

export function runtimeNowMs(): number {
  return overrides.nowMs ? overrides.nowMs() : Date.now();
}

export function runtimeNowSec(): number {
  return Math.floor(runtimeNowMs() / 1000);
}
