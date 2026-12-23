// Builds the public site's page files (the web app in read-only mode). They carry no data: world.json comes from the
// bucket at request time. The deploy refuses a build that contains data, source maps or anything but the app's own files.
import { execFileSync } from 'node:child_process';
import { readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(appDir, 'dist-public');
execFileSync(join(appDir, 'node_modules/.bin/vite'), ['build', '--outDir', out, '--emptyOutDir'], { cwd: appDir, stdio: 'inherit', env: { ...process.env, VITE_ABER_PUBLIC: '1' } });
const files = dir => readdirSync(dir).flatMap(name => { const path = join(dir, name); return statSync(path).isDirectory() ? files(path) : [path]; });
for (const file of files(out)) if (/\.map$/.test(file)) rmSync(file);
const bad = files(out).filter(file => /world\.json$|\.(db|sqlite|mp3|m4a|wav|webm|mp4)$/.test(file));
if (bad.length) { console.error(`Unexpected files in the public build: ${bad.join(', ')}`); process.exit(1); }
console.log(`Public pages built in ${out}`);
