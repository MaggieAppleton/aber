---
id: 01MAFHXDJ04B83SK58ZHZZMHS5
anchor: type FailureLimiter
created: 2026-12-22T18:58:39Z
norm: '1'
sig: 7a761200f34f726a
body_hash: e3b0c44298fc1c14
raw_hash: beb2f938a06824ae
lines: 14-14
---

The failed-login counter is injectable: Node keeps it in memory, the Worker (app/worker) keeps it in its Durable Object. Keep the default in-memory path unchanged.
