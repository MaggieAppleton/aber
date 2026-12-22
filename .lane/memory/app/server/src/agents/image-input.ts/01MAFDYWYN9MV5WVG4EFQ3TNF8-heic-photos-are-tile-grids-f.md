---
id: 01MAFDYWYN9MV5WVG4EFQ3TNF8
anchor: function tileGrid
created: 2026-12-22T17:49:34Z
norm: '1'
sig: e86f2c1f501777e8
body_hash: 2b486e1203eca220
raw_hash: b62f6b62bf238973
lines: 21-45
---

HEIC photos are tile grids: FFmpeg exposes tiles as streams and tile frames carry no displaymatrix, so grid size/offsets come from ffprobe -show_stream_groups and rotation only from the info-level stream dump. Decoding 0:v:0 returns one 512px tile.
