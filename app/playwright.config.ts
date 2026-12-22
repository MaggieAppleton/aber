import { defineConfig, devices } from '@playwright/test';
import { resolve } from 'node:path';
const directory = resolve('/private/tmp', `aber-e2e-${process.pid}`);
process.env.PLAYWRIGHT_BROWSERS_PATH ||= '/private/tmp/aber-playwright';
// Throwaway values for the auth e2e stack only; never real secrets.
export const authTokens = { login: 'e2e-login-token-' + 'l'.repeat(24), capture: 'e2e-capture-token-' + 'c'.repeat(24), mcp: 'e2e-mcp-token-' + 'm'.repeat(24), session: 'e2e-session-secret-' + 's'.repeat(24) };
// Set ABER_E2E_PORT_OFFSET when another process already holds the default ports.
const offset = Number(process.env.ABER_E2E_PORT_OFFSET || 0);
const port = (value: number) => value + offset;
const authDirectory = resolve('/private/tmp', `aber-e2e-auth-${process.pid}`);
export default defineConfig({
  testDir: './e2e', outputDir: './test-results/runs', fullyParallel: false, workers: 1,
  timeout: 45000, expect: { timeout: 12000 },
  reporter: [['list'], ['html', { open: 'never' }]],
  use: { baseURL: `http://127.0.0.1:${port(5190)}`, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [
    { name: 'chromium', testIgnore: /auth\.spec\.ts/, use: { ...devices['Desktop Chrome'], viewport: { width: 1360, height: 820 } } },
    { name: 'auth', testMatch: /auth\.spec\.ts/, use: { ...devices['Desktop Chrome'], baseURL: `http://127.0.0.1:${port(3011)}`, viewport: { width: 1360, height: 820 } } },
    { name: 'webkit-phone', testMatch: /phone\.spec\.ts/, use: { ...devices['iPhone 13'] } },
  ],
  webServer: [{
    command: `npm run seed && npx concurrently -k "tsx server/src/index.ts" "vite --host 127.0.0.1 --port ${port(5190)} --strictPort"`,
    url: `http://127.0.0.1:${port(5190)}`, timeout: 120000, reuseExistingServer: false,
    env: { AGENT_MODE: 'fake', ABER_DATA_DIR: directory, PORT: String(port(3010)), ABER_API_TARGET: `http://127.0.0.1:${port(3010)}` },
  }, {
    // The built app served by the API itself (Vite's dev server would bypass auth), on an unseeded database.
    // Plain-HTTP loopback needs the test-only cookie flag.
    command: 'npx vite build && npx tsx server/src/index.ts',
    url: `http://127.0.0.1:${port(3011)}/healthz`, timeout: 120000, reuseExistingServer: false,
    env: { AGENT_MODE: 'fake', ABER_DATA_DIR: authDirectory, PORT: String(port(3011)), ABER_SESSION_SECRET: authTokens.session, ABER_LOGIN_TOKEN: authTokens.login, ABER_CAPTURE_TOKEN: authTokens.capture, ABER_MCP_TOKEN: authTokens.mcp, ABER_INSECURE_COOKIES: '1' },
  }],
});
