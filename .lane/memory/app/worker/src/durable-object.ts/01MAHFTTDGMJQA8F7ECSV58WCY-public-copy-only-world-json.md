---
id: 01MAHFTTDGMJQA8F7ECSV58WCY
anchor: method publishNow
created: 2026-12-23T13:00:46Z
norm: '1'
---

Public copy: only world.json goes to the aber-public bucket, built by server/src/export/public-world.ts (allowlist, shared with the local export). A failed, empty or leaking export must return ok:false BEFORE any put so the last good copy stays. Publishing is off until publishSwitch(true); the public Worker (app/public-worker) must keep exactly one binding, PUBLIC_SITE.
