---
id: 01MAFK2Y5P6HRBFQX2EN02ZGM7
anchor: method constructor
created: 2026-12-22T19:19:09Z
norm: '1'
sig: c1817a64631edf32
body_hash: fbc9c980b3bd7d40
raw_hash: 114e6e72ad04f501
lines: 33-46
---

A DO has one live instance, so any 'running' job at construction is an orphan from a killed instance; re-queued at once (staleAfterMs:0). 10-min stale rule + deadman alarm are the backstop. Alarms auto-fire in vitest workerd: tests wait for quiescence.
