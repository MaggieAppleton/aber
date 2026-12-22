# Media on the Worker

Voice notes, photos and files are stored untouched in R2 (binding `MEDIA`, bucket `aber-media`) under `media/YYYY/MM/<id><ext>`. The database keeps the same paths as the Node app.

## Upload paths
- **Browser**: `POST /api/uploads` ({name, type, size}) → `PUT /api/uploads/:id/parts/:n` (16 MiB pieces, exact size) → `POST /api/uploads/:id/complete`. Then `POST /api/dumps` with `uploads: [ids]` (or `POST /api/media` with `{upload: id}`). Up to 250 MB. The web client falls back to the old FormData upload when these endpoints are missing (Node server).
- **Shortcut/curl**: multipart `POST /api/dumps` is streamed straight into R2. Cloudflare caps a single request at 100 MB, so bigger files need the staged path.
- Unclaimed staged uploads are swept after 24 hours (when the next upload starts).

## Serving
`GET /media/:id` supports `Range`, and `?original`. HEIC/HEIF are shown as a JPEG display copy made on first request (`<path>.display.jpg`).

## Models
- Images: JPEG, PNG, WebP and GIF go through as they are. HEIC/HEIF are decoded with libheif (WASM, LGPL-3.0) to a 1600px JPEG (`<path>.model.jpg`). Photos built from tiles (every iPhone photo above 12 MP, including 24 MP at 5712x4284 and 48 MP at 8064x6048) are decoded one 512 px tile at a time and shrunk as they go, so memory stays small whatever the size, up to 64 megapixels like the Node app. A HEIC that is not tiled is decoded whole and refused above 20 megapixels, and files above 32 MB are refused, each with a clear job error; the original is always kept.
- Audio: files up to 24 MB are sent whole. Longer m4a/mp4, fragmented mp4, webm, mp3, wav, ogg/opus and flac are cut in the Worker at the quietest frame near each target (no re-encode), so words are not clipped. Other formats over 24 MB fail the transcribe job with a clear message; the original is kept.

## Tests
`npm run worker:test`. Audio fixtures in `worker/test/fixtures` come from `make-fixtures.sh` (needs ffmpeg). `worker/scripts/e2e-media.cjs` drives a real Chrome against `wrangler dev`.
