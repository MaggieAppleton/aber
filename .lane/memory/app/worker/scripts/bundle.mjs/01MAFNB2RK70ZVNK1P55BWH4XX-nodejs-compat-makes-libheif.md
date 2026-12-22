---
id: 01MAFNB2RK70ZVNK1P55BWH4XX
anchor: const wasm
created: 2026-12-22T19:58:33Z
norm: '1'
---

nodejs_compat makes libheif-js think it runs in Node and read files, so the bundle patches that check to false. The transcribe, image-input and fs modules are swapped only in this bundle, not under vitest.
