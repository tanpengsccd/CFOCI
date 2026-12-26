import { build } from 'esbuild';

const buildVersion = (process.env.APP_VERSION || '').trim();
const buildChannel = (
  process.env.CFOCI_CHANNEL ||
  (process.env.WORKERS_CI_BRANCH === 'beta' ? 'beta' : '') ||
  process.env.CHANNEL ||
  ''
).trim();
const buildCommit = (
  process.env.CFOCI_COMMIT_SHA ||
  process.env.WORKERS_CI_COMMIT_SHA ||
  process.env.COMMIT_SHA ||
  process.env.GITHUB_SHA ||
  ''
).trim();

await build({
  absWorkingDir: import.meta.dirname + '/..',
  entryPoints: ['worker/src/index.ts'],
  outfile: 'docker/dist/worker.mjs',
  bundle: true,
  format: 'esm',
  target: 'es2022',
  platform: 'browser',
  conditions: ['workerd', 'worker', 'browser', 'module', 'import'],
  mainFields: ['browser', 'module', 'main'],
  external: ['node:*', 'cloudflare:*'],
  define: {
    __CFOCI_BUILD_VERSION__: JSON.stringify(buildVersion),
    __CFOCI_BUILD_CHANNEL__: JSON.stringify(buildChannel),
    __CFOCI_BUILD_COMMIT__: JSON.stringify(buildCommit),
  },
  logLevel: 'info',
});
