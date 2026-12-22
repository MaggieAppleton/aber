// Makes `env` from cloudflare:workers and cloudflare:test carry the Worker's bindings.
declare namespace Cloudflare {
  interface Env extends import('./env.js').Env {}
}
