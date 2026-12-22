---
id: 01MAFNB2S20GRSMGGYK7MT0NW5
anchor: function splitMp3
created: 2026-12-22T19:58:33Z
norm: '1'
sig: 76795d758e2ee7ee
body_hash: 446f987d3038b3a2
raw_hash: b7b92c13a7f07d15
lines: 105-146
---

mp3 cut points use global_gain and an empty granule as the quiet signal because CBR frame sizes are flat. The Xing/Info frame is dropped from pieces. webm, mp3 and ogg cuts are best effort; every format decodes clean in ffmpeg checks.
