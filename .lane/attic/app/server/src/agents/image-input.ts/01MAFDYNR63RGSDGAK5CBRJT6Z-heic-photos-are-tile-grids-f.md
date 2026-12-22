---
id: 01MAFDYNR63RGSDGAK5CBRJT6Z
anchor: async function tileGrid
created: 2026-12-22T17:49:26Z
norm: '1'
---

HEIC photos are tile grids: FFmpeg exposes tiles as streams and tile frames carry no displaymatrix, so grid size/offsets come from ffprobe -show_stream_groups and rotation only from the info-level stream dump. Decoding 0:v:0 returns one 512px tile.
