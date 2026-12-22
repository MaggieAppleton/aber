import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readPublicWorld } from '../server/src/export/public-snapshot.js';

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const files = (dir: string): string[] => readdirSync(dir).flatMap(name => { const path = join(dir, name); return statSync(path).isDirectory() ? files(path) : [path]; });

/** Builds the read-only static site: the web app in public mode plus world.json, from the data dir's database. */
export async function exportPublicSite({ dataDir, outDir, buildWeb = true }: { dataDir: string; outDir: string; buildWeb?: boolean }) {
  const world = await readPublicWorld(dataDir);
  const json = JSON.stringify(world);
  for (const local of [resolve(dataDir), homedir(), '/Users/']) if (json.includes(local)) throw new Error('The snapshot contains a local path; refusing to write it');
  if (buildWeb) execFileSync(join(appDir, 'node_modules/.bin/vite'), ['build', '--outDir', resolve(outDir), '--emptyOutDir'], { cwd: appDir, stdio: 'inherit', env: { ...process.env, VITE_ABER_PUBLIC: '1' } });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'world.json'), json);
  for (const file of files(outDir)) if (/\.map$/.test(file)) rmSync(file);
  return { outDir, themes: world.themes.length, theories: world.theories.length, signals: world.signals.length, prototypes: world.prototypes.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
  const dataDir = arg('data'), outDir = arg('out') ?? resolve(appDir, 'dist-public');
  if (!dataDir) { console.error('Usage: npm run export:public -- --data <data dir> [--out <dir>]'); process.exit(1); }
  console.log(await exportPublicSite({ dataDir, outDir }));
}
