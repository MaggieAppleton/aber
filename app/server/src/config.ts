import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { resolveSecurityConfig } from './security-config.js';
export const appDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const repoDir = resolve(appDir, '..');
const envFile = process.env.ABER_ENV_FILE ? resolve(process.env.ABER_ENV_FILE) : resolve(repoDir, '.env');
if (process.env.ABER_ENV_FILE && !existsSync(envFile)) throw new Error('ABER_ENV_FILE does not exist');
if (existsSync(envFile)) {
  const values = parseEnv(readFileSync(envFile, 'utf8'));
  for (const [key, value] of Object.entries(values)) if (process.env[key] === undefined) process.env[key] = value;
}
const security = resolveSecurityConfig(process.env);
export const config = {
  dataDir: resolve(process.env.ABER_DATA_DIR || resolve(appDir, 'data')),
  ...security, port: Number(process.env.PORT || 3000),
  agentMode: process.env.AGENT_MODE || 'live',
  dailySpendCap: Number(process.env.DAILY_SPEND_CAP_USD || 5),
  maxCaptureBytes: 250 * 1024 * 1024,
};
mkdirSync(resolve(config.dataDir, 'media'), { recursive: true });
