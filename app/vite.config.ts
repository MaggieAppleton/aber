import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
const publicSnapshot = process.env.VITE_ABER_PUBLIC === '1';
// The read-only snapshot loads nothing from any other origin: no web fonts, and a policy that refuses fetches elsewhere.
const snapshotHtml: Plugin = {
  name: 'aber-public-html',
  transformIndexHtml: html => html
    .replace(/<link rel="(?:preconnect|stylesheet)" href="https:[^>]*>/g, '')
    .replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'self'; form-action 'none'"/>`),
};
export default defineConfig({
  root: fileURLToPath(new URL('./web', import.meta.url)), plugins: [react(), ...(publicSnapshot ? [snapshotHtml] : [])],
  base: publicSnapshot ? './' : '/',
  server: { host: '127.0.0.1', port: 5174, strictPort: true,
    proxy: Object.fromEntries(['/api', '/media', '/healthz'].map(path => [path, process.env.ABER_API_TARGET || 'http://127.0.0.1:3000'])) },
  build: { outDir: 'dist', emptyOutDir: true },
});
