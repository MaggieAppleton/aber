---
id: 01MAFRR1H2SYZ6QMW6G5CP2K26
anchor: function heicToJpeg
created: 2026-12-22T20:58:03Z
norm: '1'
sig: 51d15ffa242331ab
body_hash: ce1c6d1267406e48
raw_hash: 4cdd50c20a023aeb
lines: 131-193
---

Offsets from _heif_image_handle_get_image_tiling are libheif's 'excess' (image size mod tile size, moved around by irot), not the crop. The crop is tile - offset when offset is non-zero. Verified against the rotated tiled fixture and a rotated 48MP fixture.
