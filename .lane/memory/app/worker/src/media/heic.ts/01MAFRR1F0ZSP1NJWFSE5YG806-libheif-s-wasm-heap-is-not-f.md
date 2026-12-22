---
id: 01MAFRR1F0ZSP1NJWFSE5YG806
anchor: const HEIC_MAX_PIXELS
created: 2026-12-22T20:58:03Z
norm: '1'
sig: 3b4bd100398b4da8
body_hash: e3b0c44298fc1c14
raw_hash: 7c490a652db9fd87
lines: 12-12
supersedes: 01MAFN9YFB09F7ASFFDDPNVT6A
---

libheif's wasm heap is not freed by deleting images, so the instance is dropped after each decode. A whole-picture decode of 12MP needs about 61MB of the Worker's 128MB, so untiled HEICs stay capped at 20MP. Tiled (grid) photos, which every iPhone photo above 12MP is, are decoded one tile at a time and shrunk on the way, so they are allowed to 64MP like the Node app. libheif's tiling left/top offsets are the used part of the last tile, not the crop; heic.ts converts them.
