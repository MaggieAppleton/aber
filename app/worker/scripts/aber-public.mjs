#!/usr/bin/env node
// One command to publish the public copy now, take it down, or see where it stands.
//
//   npm run public -- publish  --url https://aber.YOURNAME.workers.dev
//   npm run public -- takedown --url https://aber.YOURNAME.workers.dev
//   npm run public -- status   --url https://aber.YOURNAME.workers.dev
//
// `publish` switches publishing on (the nightly 03:47 UTC run) and publishes right now. `takedown` switches it off and
// deletes the published copy; the public address then says nothing is published (an edge location may show the old file
// for up to 5 minutes). Neither touches your notes.
// The admin routes need ABER_ADMIN_TOKEN, which normally does not exist. If it is not set in the environment, this
// command creates a one-off token as a Worker secret, uses it, and deletes it again, so you run one command and nothing is left open.
// Needs wrangler signed in to the Cloudflare account. Output is counts only, never note text.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '../..');
const wrangler = join(appDir, 'node_modules/.bin/wrangler');
const config = join(appDir, 'worker/wrangler.jsonc');
const args = process.argv.slice(2);
const command = args[0];
const option = name => { const at = args.indexOf(`--${name}`); return at >= 0 ? args[at + 1] : undefined; };
const base = (option('url') || '').replace(/\/$/, '');
const publicUrl = (option('public') || '').replace(/\/$/, '');
class Stop extends Error {}
const die = text => { throw new Stop(text); };
const say = text => console.log(text);

if (!['publish', 'takedown', 'status'].includes(command) || !/^https:\/\//.test(base)) { console.error('Usage: aber-public.mjs <publish|takedown|status> --url https://<private app address> [--public https://<public address>]'); process.exit(1); }

let token = process.env.ABER_ADMIN_TOKEN || '';
let temporary = false;
const secret = (...a) => execFileSync(wrangler, ['secret', ...a, '-c', config], { cwd: appDir, stdio: ['pipe', 'ignore', 'inherit'], input: token });

async function api(method) {
  const response = await fetch(`${base}/api/admin/publish`, { method, headers: { authorization: `Bearer ${token}` } });
  const body = await response.json().catch(() => ({}));
  return { status: response.status, body };
}
const sleep = ms => new Promise(done => setTimeout(done, ms));

async function run() {
  if (!token) {
    token = randomBytes(32).toString('base64url');
    temporary = true;
    say('Creating a one-off admin token ...');
    secret('put', 'ABER_ADMIN_TOKEN');
    for (let i = 0; i < 60; i++) { if ((await api('GET')).status === 200) break; await sleep(1500); if (i === 59) die('The one-off token did not take effect in time. Nothing was changed; run it again.'); }
  }
  const method = { publish: 'POST', takedown: 'DELETE', status: 'GET' }[command];
  const { status, body } = await api(method);
  if (status === 401 || status === 404) die('The admin routes refused the token.');
  if (command === 'publish') {
    if (!body.ok) die(`Not published: ${body.reason || status}. The last good copy (if any) is still up.`);
    say(`Published ${body.themes} themes, ${body.theories} theories, ${body.signals} signals, ${body.prototypes} prototypes at ${body.at}. It refreshes every night at 03:47 UTC.`);
  } else if (command === 'takedown') {
    say('Taken down: the public copy is deleted and the nightly publish is off. Public edge caches can show the old copy for up to 5 minutes.');
  } else {
    say(`Publishing is ${body.enabled ? 'ON (nightly 03:47 UTC)' : 'OFF'}. ${body.published ? `A copy from ${body.at} is up: ${JSON.stringify(body.counts)}.` : 'No copy is published.'}`);
  }
  if (publicUrl) { const r = await fetch(`${publicUrl}/world.json`, { cache: 'no-store' }); say(`${publicUrl}/world.json answers ${r.status}`); }
}

try { await run(); }
catch (error) { console.error(`\n${error.message}`); process.exitCode = 1; }
finally {
  if (temporary) {
    token = '';
    try { execFileSync(wrangler, ['secret', 'delete', 'ABER_ADMIN_TOKEN', '-c', config], { cwd: appDir, stdio: ['ignore', 'ignore', 'inherit'] }); say('One-off admin token deleted.'); }
    catch { console.error('\nCould not delete the one-off ABER_ADMIN_TOKEN. Delete it now: npx wrangler secret delete ABER_ADMIN_TOKEN -c worker/wrangler.jsonc'); process.exitCode = 1; }
  }
}
