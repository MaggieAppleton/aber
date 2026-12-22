import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const shim = (name: string) => fileURLToPath(new URL(`./shim/${name}`, import.meta.url));
// Runs the app's own unmodified tests inside a Durable Object: `vitest` gets a per-test-DO harness,
// the better-sqlite3 database module gets the DO adapter, and config.ts loses its filesystem work.
const redirectAppTests = {
  name: 'aber-app-redirects',
  enforce: 'pre' as const,
  resolveId(source: string, importer?: string) {
    if (!importer || !importer.includes('/app/server/src/')) return null;
    if (source === 'vitest') return shim('harness.ts');
    if (/(^|\/)db\/index(\.js)?$/.test(source) || (source === './index.js' && /\/app\/server\/src\/db\/[^/]+$/.test(importer))) return shim('app-db.ts');
    if (/(^|\/)config\.js$/.test(source) && !importer.endsWith('config.test.ts')) return shim('app-config.ts');
    if (/(^|\/)prompts\.js$/.test(source) && importer.includes('/agents/')) return shim('app-prompts.ts');
    return null;
  },
};

// `import bytes from './x.heic?bytes'` gives a Uint8Array of the file; tests run inside workerd, which has no repo filesystem.
const bytesImports = {
  name: 'aber-bytes-imports',
  enforce: 'pre' as const,
  load(id: string) {
    if (!id.endsWith('?bytes')) return null;
    return `export default Uint8Array.from(atob(${JSON.stringify(readFileSync(id.slice(0, -6)).toString('base64'))}), c => c.charCodeAt(0));`;
  },
};

export default defineConfig({
  root: fileURLToPath(new URL('..', import.meta.url)),
  plugins: [bytesImports, redirectAppTests, cloudflareTest({ wrangler: { configPath: fileURLToPath(new URL('./wrangler.jsonc', import.meta.url)) }, miniflare: { bindings: {
    HOST: '127.0.0.1', ABER_INSECURE_COOKIES: '1', ABER_ALLOWED_HOSTS: 'aber.example.test',
    ABER_SESSION_SECRET: 'test-session-secret-000000000000001', ABER_LOGIN_TOKEN: 'test-login-token-0000000000000002',
    ABER_CAPTURE_TOKEN: 'test-capture-token-00000000000003', ABER_MCP_TOKEN: 'test-mcp-token-0000000000000000004', ABER_ADMIN_TOKEN: 'test-admin-token-0000000000000000005',
    AGENT_MODE: 'fake', JEV_MODE: 'off', DAILY_SPEND_CAP_USD: '5',
  } } })],
  server: { fs: { strict: false } },
  test: {
    include: ['worker/test/**/*.test.ts', 'server/src/tools/**/*.test.ts', 'server/src/db/schema.test.ts', 'server/src/jobs/**/*.test.ts'],
    testTimeout: 30000, exclude: ['**/node_modules/**'], env: { AGENT_MODE: 'fake', JEV_MODE: 'off' },
  },
});
