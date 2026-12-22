---
id: 01MAFN9YFB09F7ASFFDDPNVT6A
anchor: const HEIC_MAX_PIXELS
created: 2026-12-22T19:57:56Z
norm: '1'
sig: 3b4bd100398b4da8
body_hash: e3b0c44298fc1c14
raw_hash: 7c490a652db9fd87
lines: 12-12
---

libheif's wasm heap is not freed by deleting images, so the instance is dropped after each decode. 12MP needs about 61MB of the Worker's 128MB; the cap is 20MP and larger photos are refused with a clear error (the Node app accepts up to 64MP).
