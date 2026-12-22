// Bundles the Worker with the two Node-only modules swapped for Worker versions (config.ts reads the filesystem,
// prompts.ts reads .md files), so the Node server source needs no changes. wrangler then packages worker/dist.
import { build } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
// WebAssembly stays a separate file next to the bundle: wrangler uploads `import x from './x.wasm'` as a compiled module.
const wasm = {
  name: 'aber-worker-wasm',
  setup(b) {
    b.onResolve({ filter: /\.wasm$/ }, args => {
      const file = createRequire(args.importer).resolve(args.path);
      mkdirSync(here('../dist'), { recursive: true });
      const name = file.split('/').pop();
      copyFileSync(file, here(`../dist/${name}`));
      return { path: `./${name}`, external: true };
    });
    // nodejs_compat makes libheif's "am I in Node" check pass, which would read files; it must take the browser path.
    b.onLoad({ filter: /libheif-wasm\/libheif\.js$/ }, async args => {
      const source = await readFile(args.path, 'utf8');
      const patched = source.replace('typeof process=="object"&&typeof process.versions=="object"&&typeof process.versions.node=="string"', 'false');
      if (patched === source) throw new Error('libheif.js changed: its Node check was not found');
      return { contents: patched, loader: 'js' };
    });
  },
};
const swap = {
  name: 'aber-worker-swaps',
  setup(b) {
    b.onResolve({ filter: /(^|\/)config\.js$/ }, args => args.importer.includes('/server/src/') ? { path: here('../shim/runtime-config.ts') } : null);
    b.onResolve({ filter: /(^|\/)transcribe\.js$/ }, args => args.importer.includes('/server/src/jobs/') ? { path: here('../shim/app-transcribe.ts') } : null);
    b.onResolve({ filter: /(^|\/)image-input\.js$/ }, args => args.importer.includes('/server/src/agents/jobs/') ? { path: here('../shim/app-image-input.ts') } : null);
    // The few file calls the job code makes (stat, rm) become R2 calls.
    b.onResolve({ filter: /^node:fs\/promises$/ }, args => /\/server\/src\/(agents\/jobs|jobs)\//.test(args.importer) ? { path: here('../shim/fs.ts') } : null);
    b.onResolve({ filter: /(^|\/)fetch-article\.js$/ }, args => /\/server\/src\/agents\/jobs\//.test(args.importer) || args.importer.includes('/worker/src/') ? { path: here('../shim/app-fetch-article.ts') } : null);
    b.onResolve({ filter: /(^|\/)prompts\.js$/ }, args => args.importer.includes('/server/src/agents/') ? { path: here('../shim/app-prompts.ts') } : null);
  },
};

await build({
  entryPoints: [here('../src/index.ts')], outfile: here('../dist/worker.js'),
  bundle: true, format: 'esm', platform: 'neutral', target: 'es2023', sourcemap: true, logLevel: 'warning',
  conditions: ['workerd', 'worker', 'browser'], mainFields: ['browser', 'module', 'main'],
  external: ['cloudflare:*', 'node:*', 'fs', 'path'] /* libheif.js names them behind a Node check that is patched out */, plugins: [swap, wasm],
});
