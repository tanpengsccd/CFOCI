import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { DEFAULT_BUILD_META_CACHE, resolveBuildMeta } from '../scripts/build-meta.mjs';

const rootDir = path.resolve(import.meta.dirname, '..');

function parseOutfile(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--outfile' && argv[i + 1]) {
      return argv[i + 1];
    }
    if (arg && arg.startsWith('--outfile=')) {
      return arg.slice('--outfile='.length);
    }
  }
  return 'docker/dist/worker.mjs';
}

const outfileRel = parseOutfile(process.argv.slice(2));
const outfileAbs = path.resolve(rootDir, outfileRel);
fs.mkdirSync(path.dirname(outfileAbs), { recursive: true });

// 与 web/vite.config.ts 共用 scripts/build-meta.mjs 单一真源：
// 优先读当前进程环境变量（Docker --build-arg / Workers Builds WORKERS_CI_BRANCH），
// 若 deploy 阶段未透传则平滑回退读取 build:frontend 写入的 .wrangler/build-meta.json。
const buildMeta = resolveBuildMeta(process.env, {
  fallbackCachePath: DEFAULT_BUILD_META_CACHE,
});

await build({
  absWorkingDir: rootDir,
  entryPoints: ['worker/src/index.ts'],
  outfile: outfileRel,
  bundle: true,
  format: 'esm',
  target: 'es2022',
  platform: 'browser',
  conditions: ['workerd', 'worker', 'browser', 'module', 'import'],
  mainFields: ['browser', 'module', 'main'],
  external: ['node:*', 'cloudflare:*'],
  define: {
    __CFOCI_BUILD_VERSION__: JSON.stringify(buildMeta.version),
    __CFOCI_BUILD_CHANNEL__: JSON.stringify(buildMeta.channel),
    __CFOCI_BUILD_COMMIT__: JSON.stringify(buildMeta.commit),
  },
  logLevel: 'info',
});
