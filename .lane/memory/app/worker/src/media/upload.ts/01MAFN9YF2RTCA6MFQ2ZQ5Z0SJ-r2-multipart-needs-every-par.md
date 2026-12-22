---
id: 01MAFN9YF2RTCA6MFQ2ZQ5Z0SJ
anchor: function storeStream
created: 2026-12-22T19:57:56Z
norm: '1'
sig: 03e9c7badb26fe23
body_hash: beaa5895e74c58cf
raw_hash: 036e80e05470dab2
lines: 26-65
---

R2 multipart needs every part the same size except the last, so uploads are re-chunked to exactly 16 MiB; below that a plain put is used. The SHA-256 is computed while streaming through DigestStream.
