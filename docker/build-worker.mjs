import { build } from 'esbuild';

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
  logLevel: 'info',
});
