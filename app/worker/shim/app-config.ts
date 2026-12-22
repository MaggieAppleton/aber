// Stand-in for app/server/src/config.ts: no fs, no .env, no mkdir at import time.
export const appDir = '/app';
export const repoDir = '/';
export const config = { dataDir: '/tmp/aber-trial', host: '127.0.0.1', port: 0, agentMode: 'fake', dailySpendCap: 5, maxCaptureBytes: 250 * 1024 * 1024 };
