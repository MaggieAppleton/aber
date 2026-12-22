// Runs the app's own vitest files, unmodified, inside a fresh SQLite Durable Object per test.
// 'vitest' is redirected here for files under app/server/src: it/test/beforeEach/afterEach bodies
// execute inside runInDurableObject so createDatabase() can hand out that DO's synchronous storage.
import * as real from 'vitest';
import { env, runInDurableObject } from 'cloudflare:test';

let seq = 0;
const run = Math.random().toString(36).slice(2);
export let currentStorage: DurableObjectStorage | undefined;

real.beforeEach(() => { seq++; });

const inDo = <A extends unknown[]>(fn: (...args: A) => unknown) => async (...args: A) => {
  const stub = (env as any).ABER.get((env as any).ABER.idFromName(`${run}-${seq}`));
  let result: unknown;
  await runInDurableObject(stub, async (_instance: unknown, state: DurableObjectState) => {
    currentStorage = state.storage;
    result = await fn(...args);
  });
  return result;
};

const wrapArgs = (args: unknown[]) => args.map(a => (typeof a === 'function' ? inDo(a as any) : a));
const wrapTest = (base: any) => {
  const wrapped: any = (name: unknown, ...rest: unknown[]) => base(name, ...wrapArgs(rest));
  wrapped.each = (...cases: unknown[]) => (name: unknown, ...rest: unknown[]) => base.each(...cases)(name, ...wrapArgs(rest));
  wrapped.skip = base.skip; wrapped.only = (name: unknown, ...rest: unknown[]) => base.only(name, ...wrapArgs(rest));
  return wrapped;
};

export * from 'vitest';
export const it = wrapTest(real.it);
export const test = wrapTest(real.test);
export const beforeEach = (fn: any, timeout?: number) => real.beforeEach(inDo(fn), timeout);
export const afterEach = (fn: any, timeout?: number) => real.afterEach(inDo(fn), timeout);
