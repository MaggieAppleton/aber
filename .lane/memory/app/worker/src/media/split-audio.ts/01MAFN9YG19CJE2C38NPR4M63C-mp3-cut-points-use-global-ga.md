---
id: 01MAFN9YG19CJE2C38NPR4M63C
anchor: global_gain
created: 2026-12-22T19:57:56Z
norm: '1'
---

mp3 cut points use global_gain and an empty granule as the quiet signal because CBR frame sizes are flat. The Xing/Info frame is dropped from pieces. webm, mp3 and ogg cuts are best effort; every format decodes clean in ffmpeg checks.
