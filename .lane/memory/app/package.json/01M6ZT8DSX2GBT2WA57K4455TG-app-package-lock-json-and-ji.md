---
id: 01M6ZT8DSX2GBT2WA57K4455TG
anchor: '@file'
created: 2026-11-09T09:29:32Z
norm: '1'
sig: 021fb596db81e6d0
body_hash: d5ea19d9d8d48d0e
raw_hash: c58cecb41e6249c6
lines: 1-72
---

app/package-lock.json and jig/bun.lock are separate resolution roots: keep npm for the app and Bun for the standalone jig; pin against each existing lock rather than converting managers.
