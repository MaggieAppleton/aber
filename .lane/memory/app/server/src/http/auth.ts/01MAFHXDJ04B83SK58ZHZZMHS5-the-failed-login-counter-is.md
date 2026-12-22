---
id: 01MAFHXDJ04B83SK58ZHZZMHS5
anchor: type FailureLimiter
created: 2026-12-22T18:58:39Z
norm: '1'
---

The failed-login counter is injectable: Node keeps it in memory, the Worker (app/worker) keeps it in its Durable Object. Keep the default in-memory path unchanged.
