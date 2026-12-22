---
id: 01MAFDYNRFY54CQKTY432J8FR5
anchor: function audioDuration
created: 2026-12-22T17:49:26Z
norm: '1'
sig: a3c4e93f515bc4d8
body_hash: d74c5d470627c5bf
raw_hash: 64b127d5b7e6cb65
lines: 20-32
---

MediaRecorder webm has no header duration; length is measured by a packet-copy scan, not decoding. Over 24 MB audio is re-encoded to <=8 minute 16 kHz mono mp3 chunks, so the 25 MB provider limit never applies to the upload.
