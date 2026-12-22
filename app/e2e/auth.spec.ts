import { test, expect } from '@playwright/test';
import { authTokens } from '../playwright.config';

test('login link signs in, empties the URL, survives a reload and unlocks SSE and media', async ({ page, request, baseURL }) => {
  const anonymous = await request.get('/api/world');
  expect(anonymous.status()).toBe(401);

  const redirect = await request.get('/', { maxRedirects: 0 });
  expect(redirect.status()).toBe(302);
  expect(redirect.headers().location).toBe('/login');
  await page.goto(`/login#${authTokens.login}`);
  await expect(page.getByText('Since you last looked', { exact: true })).toBeVisible();
  expect(page.url().startsWith(`${baseURL}/`)).toBe(true);
  expect(new URL(page.url()).pathname).toBe('/');
  expect(page.url()).not.toContain(authTokens.login);

  await page.reload();
  await expect(page.getByText('Since you last looked', { exact: true })).toBeVisible();
  expect(page.url()).not.toContain(authTokens.login);

  const cookies = await page.context().cookies();
  const session = cookies.find(cookie => cookie.name === 'aber_session');
  expect(session?.httpOnly).toBe(true); expect(session?.sameSite).toBe('Strict');

  const events = await page.evaluate(() => new Promise<string>((resolve, reject) => {
    const stream = new EventSource('/api/events/stream');
    stream.onmessage = event => { stream.close(); resolve(event.data); };
    stream.onerror = () => { stream.close(); reject(new Error('SSE refused')); };
  }));
  expect(JSON.parse(events).type).toBe('changed');

  const upload = await request.post('/api/media', {
    headers: { Authorization: `Bearer ${authTokens.capture}` },
    multipart: { file: { name: 'pixel.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64') } },
  });
  expect(upload.status()).toBe(201);
  const { id } = await upload.json();
  expect((await request.get(`/media/${id}`)).status()).toBe(401);
  const viaCookie = await page.evaluate(async mediaId => (await fetch(`/media/${mediaId}`)).status, id);
  expect(viaCookie).toBe(200);
  const image = await page.evaluate(mediaId => new Promise<boolean>(resolve => {
    const element = new Image(); element.onload = () => resolve(true); element.onerror = () => resolve(false); element.src = `/media/${mediaId}`;
  }), id);
  expect(image).toBe(true);
});

test('a wrong login link shows a failure and sets no session', async ({ page }) => {
  await page.goto('/login#not-the-token');
  await expect(page.getByText("That link didn't work")).toBeVisible();
  expect(page.url()).not.toContain('not-the-token');
  expect((await page.context().cookies()).some(cookie => cookie.name === 'aber_session')).toBe(false);
});

test('/mcp needs its own token on the deployed-mode server', async ({ request }) => {
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  const headers = { Accept: 'application/json, text/event-stream' };
  expect((await request.post('/mcp', { headers, data: body })).status()).toBe(401);
  expect((await request.post('/mcp', { headers: { ...headers, Authorization: `Bearer ${authTokens.capture}` }, data: body })).status()).toBe(403);
  expect((await request.post('/mcp', { headers: { ...headers, Authorization: `Bearer ${authTokens.mcp}` }, data: body })).status()).toBe(200);
  expect((await request.get('/api/world', { headers: { Authorization: `Bearer ${authTokens.mcp}` } })).status()).toBe(403);
});
