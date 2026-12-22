#!/bin/sh
# Regenerates the small synthetic fixtures the media tests use. Needs ffmpeg, ImageMagick and libheif's heif-enc.
# audio-*: 40 s of tone with 2.5 s of silence at 10-12.5 s, 20-22.5 s and 30-32.5 s (the places a cut should land).
set -e
cd "$(dirname "$0")"
SRC="aevalsrc='sin(2*PI*440*t)*gt(mod(t,10),2.5)*0.5':s=8000:d=40"
for spec in "m4a:-c:a aac -b:a 12k" "webm:-c:a libopus -b:a 10k" "mp3:-c:a libmp3lame -b:a 16k" "ogg:-c:a libopus -b:a 10k" "flac:-c:a flac -sample_fmt s16"; do
  ext=${spec%%:*}; opts=${spec#*:}
  ffmpeg -v error -y -f lavfi -i "$SRC" $opts audio.$ext
done
ffmpeg -v error -y -f lavfi -i "$SRC" -c:a aac -b:a 12k -movflags +empty_moov+default_base_moof -frag_duration 1000000 audio-fragmented.m4a
ffmpeg -v error -y -f lavfi -i "$SRC" -ar 4000 -ac 1 -c:a pcm_u8 audio.wav
# A smooth 12 megapixel photo (4000x3000), about what an iPhone writes.
magick -size 4000x3000 gradient:'#2060d0-#f0a030' -rotate 0 big-photo.png
heif-enc -q 40 big-photo.png -o big-photo.heic
rm big-photo.png
