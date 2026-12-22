// Real-browser check of slice 3 against a local `wrangler dev`. Usage: node worker/scripts/e2e-media.cjs <baseUrl> <dir>
// <dir> holds: speech.wav (fake microphone), long-voice.m4a, tiled-rotated.heic, photo.jpg, big250.bin
const { chromium } = require('playwright');
const path = require('node:path');
const base = process.argv[2] || 'http://localhost:8799';
const dir = process.argv[3] || '/tmp/s3/e2e';
const token = process.env.ABER_LOGIN_TOKEN || 'local-login-token-000000000000000002';
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

(async () => {
  const browser = await chromium.launch({ channel: 'chrome', args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${dir}/speech.wav`] });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const requests = [];
  page.on('response', r => { const u = new URL(r.url()); if (u.pathname.startsWith('/api/uploads') || u.pathname === '/api/dumps') requests.push(`${r.request().method()} ${u.pathname} ${r.status()}`); });
  page.on('pageerror', e => log('PAGE ERROR', e.message));
  const login = await context.request.post(`${base}/api/session`, { data: { token } });
  if (login.status() !== 204) throw new Error(`login ${login.status()}`);
  await page.goto(base);
  const open = async () => { if (!(await page.locator('button[aria-label="Attach"]').count())) await page.click('button[aria-label="Dump or ask (⌘J)"]'); await page.waitForSelector('button[aria-label="Attach"]'); };
  await page.waitForSelector('button[aria-label="Dump or ask (⌘J)"]', { timeout: 30000 });
  const shot = name => page.screenshot({ path: `${dir}/${name}.png` });

  const send = async () => {
    await page.click('button[aria-label="Dump (Return)"]');
  };

  log('voice note');
  await open();
  await page.click('button[aria-label="Record a voice note"]');
  await page.waitForTimeout(6000);
  await page.click('button[aria-label="Stop and dump"]');
  await page.waitForTimeout(3000);
  await shot('1-voice');

  for (const file of (process.env.FILES || 'photo.jpg,tiled-rotated.heic,long-voice.m4a,big250.bin').split(',').filter(f => f !== '-')) {
    log('upload', file);
    await open();
    const chooser = page.waitForEvent('filechooser');
    await page.click('button[aria-label="Attach"]');
    await (await chooser).setFiles(path.join(dir, file));
    await page.waitForTimeout(1500);
    await shot(`2-${file}-staged`);
    await send().catch(e => log('send button not found', e.message.split('\n')[0]));
    await page.waitForTimeout(file === 'big250.bin' ? 60000 : 8000);
    await shot(`3-${file}-sent`);
  }
  log(requests.join('\n'));
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
