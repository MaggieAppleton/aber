import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { resolveSecurityConfig } from './security-config.js';

it('loads a selected env file without overriding exported variables or exposing its contents', () => {
  const directory = mkdtempSync(resolve(tmpdir(), 'aber-env-test-'));
  try {
    const path = resolve(directory, 'configuration.env');
    writeFileSync(path, 'TYPESAFE_API_KEY=scripted-test-value\nDAILY_SPEND_CAP_USD=1\n');
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      "await import('./server/src/config.ts'); console.log(JSON.stringify({keyPresent:!!process.env.TYPESAFE_API_KEY,cap:process.env.DAILY_SPEND_CAP_USD}));"],
    { cwd: resolve(import.meta.dirname, '../..'), encoding: 'utf8', env: { ...process.env, TYPESAFE_API_KEY: '', ABER_ENV_FILE: path, ABER_DATA_DIR: directory, DAILY_SPEND_CAP_USD: '2' } });
    expect(child.status).toBe(0);
    // An exported empty key is intentional and must not be overwritten by the file.
    expect(JSON.parse(child.stdout)).toEqual({ keyPresent: false, cap: '2' });
    const env: NodeJS.ProcessEnv = { ...process.env, ABER_ENV_FILE: path, ABER_DATA_DIR: directory };
    delete env.TYPESAFE_API_KEY;
    const loaded = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      "await import('./server/src/config.ts'); console.log(!!process.env.TYPESAFE_API_KEY);"],
    { cwd: resolve(import.meta.dirname, '../..'), encoding: 'utf8', env });
    expect(loaded.status).toBe(0); expect(loaded.stdout.trim()).toBe('true');
    expect(loaded.stdout).not.toContain('scripted-test-value');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it('fails explicitly when the selected env file is missing', () => {
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', "await import('./server/src/config.ts');"],
    { cwd: resolve(import.meta.dirname, '../..'), encoding: 'utf8', env: { ...process.env, ABER_ENV_FILE: resolve(tmpdir(), 'aber-not-an-env-file-does-not-exist') } });
  expect(child.status).not.toBe(0); expect(child.stderr).toContain('ABER_ENV_FILE does not exist');
});

const strong = (letter: string) => letter.repeat(40);
const deployed = { HOST: '0.0.0.0', ABER_ALLOWED_HOSTS: 'aber.example.ts.net', ABER_SESSION_SECRET: strong('s'), ABER_LOGIN_TOKEN: strong('l'), ABER_CAPTURE_TOKEN: strong('c'), ABER_MCP_TOKEN: strong('m') };

it('defaults to loopback with auth off and no allowed hosts', () => {
  expect(resolveSecurityConfig({})).toEqual({ host: '127.0.0.1', allowedHosts: [], auth: null });
  expect(resolveSecurityConfig({ HOST: '' }).host).toBe('127.0.0.1');
  expect(resolveSecurityConfig({ HOST: 'localhost' }).auth).toBeNull();
});

it('accepts a complete non-loopback configuration and normalises allowed hosts', () => {
  const result = resolveSecurityConfig({ ...deployed, ABER_ALLOWED_HOSTS: ' Aber.Example.ts.net, other.test ,aber.example.ts.net' });
  expect(result.host).toBe('0.0.0.0');
  expect(result.allowedHosts).toEqual(['aber.example.ts.net', 'other.test']);
  expect(result.auth?.insecureCookies).toBe(false);
});

it.each(['ABER_SESSION_SECRET', 'ABER_LOGIN_TOKEN', 'ABER_CAPTURE_TOKEN', 'ABER_MCP_TOKEN', 'ABER_ALLOWED_HOSTS'])('refuses a non-loopback host without %s', name => {
  const env: Record<string, string | undefined> = { ...deployed };
  delete env[name];
  expect(() => resolveSecurityConfig(env)).toThrow(name);
  env[name] = '';
  expect(() => resolveSecurityConfig(env)).toThrow(name);
});

it.each(['ABER_SESSION_SECRET', 'ABER_LOGIN_TOKEN', 'ABER_CAPTURE_TOKEN', 'ABER_MCP_TOKEN'])('refuses a short %s without echoing its value', name => {
  const short = 'shortvalue-123';
  try { resolveSecurityConfig({ ...deployed, [name]: short }); expect.unreachable(); } catch (error) {
    const message = (error as Error).message;
    expect(message).toContain(name); expect(message).not.toContain(short);
  }
});

it('never includes any secret value in an error', () => {
  for (const env of [{ ...deployed, ABER_ALLOWED_HOSTS: '' }, { ...deployed, ABER_ALLOWED_HOSTS: 'https://bad/' }, { ...deployed, ABER_CAPTURE_TOKEN: undefined }]) {
    try { resolveSecurityConfig(env); expect.unreachable(); } catch (error) {
      for (const letter of ['s', 'l', 'c']) expect((error as Error).message).not.toContain(strong(letter));
    }
  }
});

it('refuses an MCP token that matches another secret', () => {
  expect(() => resolveSecurityConfig({ ...deployed, ABER_MCP_TOKEN: strong('c') })).toThrow('must all be different');
});

it('requires all four secrets once any is set locally, and rejects bad allowed hosts', () => {
  expect(() => resolveSecurityConfig({ ABER_LOGIN_TOKEN: strong('l') })).toThrow('ABER_SESSION_SECRET');
  for (const bad of ['aber.test:3000', '*.ts.net', 'a/b', 'a b']) expect(() => resolveSecurityConfig({ ABER_ALLOWED_HOSTS: bad })).toThrow('ABER_ALLOWED_HOSTS');
  const local = resolveSecurityConfig({ ...deployed, HOST: '127.0.0.1', ABER_ALLOWED_HOSTS: '', ABER_INSECURE_COOKIES: '1' });
  expect(local.auth?.insecureCookies).toBe(true);
  expect(resolveSecurityConfig({ ...deployed, ABER_INSECURE_COOKIES: '1' }).auth?.insecureCookies).toBe(false);
});

it('refuses to start the process on a non-loopback host without secrets', () => {
  const env: NodeJS.ProcessEnv = { ...process.env, HOST: '0.0.0.0', ABER_ENV_FILE: undefined, ABER_DATA_DIR: mkdtempSync(resolve(tmpdir(), 'aber-host-test-')) };
  for (const name of ['ABER_SESSION_SECRET', 'ABER_LOGIN_TOKEN', 'ABER_CAPTURE_TOKEN', 'ABER_MCP_TOKEN', 'ABER_ALLOWED_HOSTS', 'ABER_ENV_FILE']) delete env[name];
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', "await import('./server/src/config.ts');"], { cwd: resolve(import.meta.dirname, '../..'), encoding: 'utf8', env });
  rmSync(env.ABER_DATA_DIR!, { recursive: true, force: true });
  expect(child.status).not.toBe(0); expect(child.stderr).toContain('ABER_SESSION_SECRET is required');
});
