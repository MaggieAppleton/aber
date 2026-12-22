// Stand-in for server/src/config.ts in the bundled Worker: no filesystem, no .env. Values come from the Worker's
// vars and secrets, which workerd exposes as process.env, read lazily so a request always sees current values.
export const appDir = '/';
export const repoDir = '/';
export const config = {
  dataDir: '/r2', // virtual: shim/fs.ts and shim/app-image-input.ts map /r2/media/<path> to the R2 key media/<path>
  host: '0.0.0.0',
  port: 0,
  get agentMode() { return process.env.AGENT_MODE || 'live'; },
  get dailySpendCap() { return Number(process.env.DAILY_SPEND_CAP_USD || 5); },
  maxCaptureBytes: 250 * 1024 * 1024,
};
