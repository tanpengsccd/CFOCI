import { startCron } from './cron.mjs';
import { access, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Miniflare } from 'miniflare';

const host = process.env.HOST || '0.0.0.0';
const port = Number(process.env.PORT || 8080);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 必须在 1–65535 之间');
const data = resolve(process.env.DATA_DIR || '/data');
const directory = resolve(import.meta.dirname, '../dist');
const secret = [process.env.ENCRYPTION_SECRET, process.env.CFOCI_MASTER_KEY, process.env.CF_OCI_MASTER_KEY, process.env.KEY_SECRET]
  .map(value => value?.trim()).find(Boolean);
if (!secret) console.warn('未配置 ENCRYPTION_SECRET，首次使用时将自动生成主密钥并存入 D1。生产环境建议初始化前显式配置强随机密钥。');

await access(resolve(directory, 'index.html'));
await mkdir(data, { recursive: true });
const mf = new Miniflare({
  host, port, modules: true,
  scriptPath: resolve(import.meta.dirname, 'dist/worker.mjs'),
  compatibilityDate: '2025-12-01',
  compatibilityFlags: ['nodejs_compat'],
  d1Persist: resolve(data, 'd1'),
  durableObjectsPersist: resolve(data, 'do'),
  d1Databases: { DB: 'cf-oci-db' /* 保留历史 SQLite 存储标识 */ },
  durableObjects: { EVENT_HUB: { className: 'EventHub', useSQLite: true } },
  bindings: {
    ...(secret && { ENCRYPTION_SECRET: secret }),
    ...(process.env.SETUP_TOKEN && { SETUP_TOKEN: process.env.SETUP_TOKEN }),
    ...(process.env.APP_VERSION && { APP_VERSION: process.env.APP_VERSION }),
    ...(process.env.CFOCI_CHANNEL && { CFOCI_CHANNEL: process.env.CFOCI_CHANNEL }),
    ...(process.env.CFOCI_COMMIT_SHA && { CFOCI_COMMIT_SHA: process.env.CFOCI_COMMIT_SHA }),
  },
  assets: {
    directory, binding: 'ASSETS',
    routerConfig: {
      has_user_worker: true,
      static_routing: { user_worker: ['/api/*', '/mcp', '/.well-known/*', '/oauth/*'] },
    },
    assetConfig: { not_found_handling: 'single-page-application' },
  },
});

let stopCron;
let stopping = false;

async function tick(scheduledTime) {
  const worker = await mf.getWorker();
  const result = await worker.scheduled({ cron: '* * * * *', scheduledTime });
  if (result.outcome !== 'ok') console.error('Cron 执行异常', result.outcome);
}

const STOP_CRON_TIMEOUT_MS = 6000;

async function shutdown(code) {
  if (stopping) return;
  stopping = true;
  try {
    if (stopCron) {
      let timer;
      await Promise.race([
        Promise.resolve().then(() => stopCron()),
        new Promise((resolveTimeout) => {
          timer = setTimeout(() => {
            console.warn(`等待 Cron 收尾超过 ${STOP_CRON_TIMEOUT_MS}ms，强制继续释放运行时`);
            resolveTimeout();
          }, STOP_CRON_TIMEOUT_MS);
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    }
    await mf.dispose();
    process.exit(code);
  } catch {
    console.error('关闭运行时失败');
    process.exit(1);
  }
}

// 接管 Miniflare 的同步退出钩子，等待 SQLite 连接关闭。
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.removeAllListeners(signal);
  process.on(signal, () => void shutdown(0));
}
try {
  await mf.ready;
  const response = await mf.dispatchFetch('http://localhost/api/health');
  if (!response.ok || !(await response.json()).ok) throw new Error('D1 初始化失败');
  const disabled = /^(1|true|yes)$/i.test(process.env.CFOCI_DISABLE_CRON || process.env.CF_OCI_DISABLE_CRON || '');
  if (!disabled) stopCron = startCron(tick);
  console.log('CFOCI 已就绪', host, port, disabled ? 'Cron 已停用' : 'Cron 每分钟执行');
} catch (error) {
  console.error('CFOCI 启动失败', error.message);
  await shutdown(1);
}
