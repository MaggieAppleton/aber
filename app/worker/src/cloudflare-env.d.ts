// Makes `env` from cloudflare:workers and cloudflare:test carry the Worker's bindings.
declare namespace Cloudflare {
  interface Env extends import('./env.js').Env {}
}

declare module '*.wasm' { const module: WebAssembly.Module; export default module }
declare module 'libheif-js/libheif-wasm/libheif.js' { const factory: unknown; export default factory }
declare module '*?bytes' { const bytes: Uint8Array; export default bytes }
