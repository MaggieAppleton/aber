---
id: 01MAFPA67XS7H44235D8WMWM5K
anchor: installAdmin
created: 2026-12-22T20:15:32Z
norm: '1'
---

Admin routes are registered before installAuth on purpose: they use their own bearer token (ABER_ADMIN_TOKEN) and 404 when it is unset; no session or capture/MCP token opens them.
