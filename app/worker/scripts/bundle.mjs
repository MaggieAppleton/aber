// Bundles the Worker with the two Node-only modules swapped for Worker versions (config.ts reads the filesystem,
// prompts.ts reads .md files), so the Node server source needs no changes. wrangler then packages worker/dist.
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const swap = {
  name: 'aber-worker-swaps',
  setup(b) {
    b.onResolve({ filter: /(^|\/)config\.js$/ }, args => args.importer.includes('/server/src/') ? { path: here('../shim/runtime-config.ts') } : null);
    b.onResolve({ filter: /(^|\/)prompts\.js$/ }, args => args.importer.includes('/server/src/agents/') ? { path: here('../shim/app-prompts.ts') } : null);
  },
};

await build({
  entryPoints: [here('../src/index.ts')], outfile: here('../dist/worker.js'),
  bundle: true, format: 'esm', platform: 'neutral', target: 'es2023', sourcemap: true, logLevel: 'warning',
  conditions: ['workerd', 'worker', 'browser'], mainFields: ['browser', 'module', 'main'],
  external: ['cloudflare:*', 'node:*'], plugins: [swap],
});
