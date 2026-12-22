---
id: 01MAFN9YFKHQFMRDE00S2Q3VQ0
anchor: libheif
created: 2026-12-22T19:57:56Z
norm: '1'
---

nodejs_compat makes libheif-js think it runs in Node and read files, so the bundle patches that check to false. The transcribe, image-input and fs modules are swapped only in this bundle, not under vitest.
