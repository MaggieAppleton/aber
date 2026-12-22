import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { AuthConfig } from '../security-config.js';

export const SESSION_COOKIE = 'aber_session';
const SESSION_SECONDS = 400 * 24 * 60 * 60;
export const MAX_FAILURES = 10;
export const FAILURE_WINDOW_MS = 60_000;

// Where failed logins are counted. The Node server keeps them in memory; the Worker keeps them in its Durable Object.
export type FailureLimiter = { limited: () => boolean | Promise<boolean>; record: () => void | Promise<void> };
export type AuthOptions = { failureDelayMs?: number; now?: () => number; failures?: FailureLimiter };

function safeEqual(a: string, b: string): boolean {
  // Hash first so the comparison is constant-time regardless of length.
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

export function signSession(secret: string, expiresAtSeconds: number): string {
  const payload = `v1.${expiresAtSeconds}`;
  return `${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`;
}

export function verifySession(secret: string, value: string | undefined, nowSeconds: number): boolean {
  const match = /^(v1\.(\d{1,12}))\.([A-Za-z0-9_-]{43})$/.exec(value || '');
  if (!match) return false;
  const expected = createHmac('sha256', secret).update(match[1]).digest('base64url');
  return safeEqual(expected, match[3]) && Number(match[2]) > nowSeconds;
}

const LOGIN_SCRIPT = `(function(){
var message=document.getElementById('message');
function fail(){message.textContent="That link didn't work";}
var raw=location.hash.slice(1);
history.replaceState(null,'',location.pathname);
if(!raw){fail();return;}
function attempt(token){
return fetch('/api/session',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',body:JSON.stringify({token:token})});
}
var decoded=raw;
try{decoded=decodeURIComponent(raw);}catch(e){}
attempt(raw).then(function(r){
if(r.status===204){location.replace('/');return;}
if(r.status===401&&decoded!==raw){return attempt(decoded).then(function(second){if(second.status===204)location.replace('/');else fail();});}
fail();
}).catch(fail);
})();`;
const scriptHash = createHash('sha256').update(LOGIN_SCRIPT).digest('base64');
const LOGIN_PAGE = `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Aber</title>
<style>body{font:16px/1.5 system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;color:#222}</style></head>
<body><p id="message">Signing in…</p><script>${LOGIN_SCRIPT}</script></body></html>`;

export function installAuth(app: Hono, auth: AuthConfig, options: AuthOptions = {}) {
  const now = options.now ?? Date.now;
  const failureDelayMs = options.failureDelayMs ?? 400;
  let failures: number[] = [];
  const memory: FailureLimiter = {
    limited: () => { failures = failures.filter(at => now() - at < FAILURE_WINDOW_MS); return failures.length >= MAX_FAILURES; },
    record: () => { failures.push(now()); },
  };
  const limiter = options.failures ?? memory;
  const hasSession = (value: string | undefined) => verifySession(auth.sessionSecret, value, Math.floor(now() / 1000));

  app.use('*', async (c, next) => {
    const path = c.req.path;
    if (path === '/healthz' || path === '/login' || path === '/api/session' || path === '/api/session/logout') return next();
    const header = c.req.header('authorization') || '';
    const bearer = /^Bearer (.+)$/i.exec(header);
    // /mcp is reachable only with the MCP token, and that token opens nothing else; a browser session does not reach it.
    if (path === '/mcp') {
      if (bearer && safeEqual(bearer[1], auth.mcpToken)) return next();
      if (bearer && safeEqual(bearer[1], auth.captureToken)) return c.json({ error: 'The capture token does not allow MCP' }, 403);
      return c.json({ error: 'MCP token required' }, 401);
    }
    if (hasSession(getCookie(c, SESSION_COOKIE))) return next();
    if (bearer && safeEqual(bearer[1], auth.mcpToken)) return c.json({ error: 'The MCP token only allows /mcp' }, 403);
    if (bearer && safeEqual(bearer[1], auth.captureToken)) {
      if (c.req.method === 'POST' && (path === '/api/dumps' || path === '/api/media')) return next();
      return c.json({ error: 'The capture token only allows capturing dumps and media' }, 403);
    }
    if (path.startsWith('/api/') || path.startsWith('/media/')) return c.json({ error: 'Sign in required' }, 401);
    return c.redirect('/login', 302);
  });

  app.get('/login', c => {
    c.header('Content-Security-Policy', `default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
    c.header('Cache-Control', 'no-store');
    return c.html(LOGIN_PAGE);
  });

  app.post('/api/session', bodyLimit({ maxSize: 4096, onError: c => c.json({ error: 'Request too large' }, 413) }), async c => {
    if (await limiter.limited()) return c.json({ error: 'Too many attempts. Wait a minute.' }, 429);
    let token: unknown;
    try { token = (await c.req.json())?.token; } catch { token = undefined; }
    if (typeof token !== 'string' || !safeEqual(token, auth.loginToken)) {
      await limiter.record();
      await sleep(failureDelayMs);
      return c.json({ error: 'Invalid token' }, 401);
    }
    const expires = Math.floor(now() / 1000) + SESSION_SECONDS;
    setCookie(c, SESSION_COOKIE, signSession(auth.sessionSecret, expires), {
      httpOnly: true, secure: !auth.insecureCookies, sameSite: 'Strict', path: '/', maxAge: SESSION_SECONDS,
    });
    c.header('Cache-Control', 'no-store');
    return c.body(null, 204);
  });

  app.post('/api/session/logout', c => {
    deleteCookie(c, SESSION_COOKIE, { path: '/', secure: !auth.insecureCookies });
    return c.body(null, 204);
  });
}
