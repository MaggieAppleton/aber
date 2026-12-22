// Seeds a LOCAL `wrangler dev` with made-up notes through the public API. Usage: node worker/scripts/seed-local.mjs [baseUrl]
const base = process.argv[2] || 'http://localhost:8787';
const token = process.env.ABER_LOGIN_TOKEN || 'local-login-token-000000000000000002';
const login = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
if (login.status !== 204) throw new Error(`login failed: ${login.status}`);
const cookie = login.headers.get('set-cookie').split(';')[0];
const post = async (path, body) => {
  const res = await fetch(base + path, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${path} ${res.status} ${await res.text()}`);
  return res.json();
};
const tool = (name, input) => post(`/api/tools/${name}`, input);
const theme = await tool('writeTheme', { name: 'Slow tools' });
const other = await tool('writeTheme', { name: 'Otters and attention' });
const theory = await tool('writeTheory', { claim: 'Tools that wait for you get used for longer', body: 'Made-up example claim for local testing.', tripwire: 'Usage drops after the first month', themes: [theme.id], confidence: 3, note: 'A hunch' });
await tool('writeTheory', { claim: 'Otters hold hands to stay together', body: 'Another made-up claim.', themes: [other.id], confidence: 2 });
for (const text of ['Noticed that the kettle makes me pause for exactly four minutes.', 'A tool that never pings me feels calmer. https://example.com/slow', 'Otters sleep holding hands so they do not drift apart.'])
  await post('/api/dumps', { text, from: 'web' });
console.log('seeded', { theme: theme.id, theory: theory.id });
