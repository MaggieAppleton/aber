# Node app vs Cloudflare Worker: parity pass

Checked on a consistent copy of the real data (159 dumps, 44 signals, 25 theories, 11 themes, 51 media files), served by the Node app on a spare port and by `wrangler dev` on another. No data content is recorded here, only counts and results.

## Compared and identical

| Area | How checked | Result |
| --- | --- | --- |
| `/api/world` | JSON compared field by field | identical (after the time-zone fix below) |
| `/api/signals`, `/api/signals?limit=10` | JSON compared | identical |
| `/api/dumps`, `/api/dumps/:id`, `/api/dumps?bin=1` | JSON compared | identical |
| `/api/objects/:kind/:id` | all 239 dumps, signals, themes, theories, prototypes, suggestions | 239 of 239 byte-identical |
| `/media/:id` | all 51 files, SHA-256 of Node vs Worker bytes | 51 of 51 identical |
| `/api/link-preview` | bad input | same 400 |
| Views: Default, Columns, Atlas, Timeline | headless Chromium at 1360x820; text length, console errors, failed requests, broken images | same text on both, no errors, no failed requests |
| Phone layout (390x844) | same walk | renders, no errors |
| Capture (`POST /api/dumps`, capture token) | live on `wrangler dev` | accepted |
| Tool actions (`/api/tools/:name`, all writes, privacy review, bin, merge, themes, search) | Node and Worker share the same tool code; Worker tests cover the paths | pass (not re-driven by hand in the browser) |
| MCP (`/mcp`) | Worker tests plus `mcp-check.mjs` from slice 1 | pass |
| Round trip | export from the Worker, open in Node on another port | same answers |

## Fixed in this slice

- **Time zone.** The Node app shows "09:30" and "Yesterday" in the machine's zone; workers always run in UTC, so times were an hour out in summer. The Worker now reads `ABER_TIMEZONE` (set in `worker/wrangler.jsonc`, `Europe/London`).
- `/api/dumps` and `/api/dumps/:id` now include the original attachments like Node.
- `/api/world` now carries `privacy` and `imagePrivacy`.
- `/api/link-preview` is real (10-minute cache).
- `/mcp` has the 1 MB body limit.
- Article and link fetching now runs on the Worker (see below).

## Login (tested on every data route)

`worker/test/move.test.ts` calls about 26 routes with no credentials, with the capture token and with the MCP token, and checks each is refused: pages, static files, `/api/world`, `/api/signals`, `/api/dumps*`, `/api/objects/*`, `/api/tools/*`, `/api/chat`, `/api/events/stream`, `/api/link-preview`, `/media/*`, `/api/uploads*`, `/api/admin/*`. Only `/healthz`, `/login`, `/api/session` and `/api/session/logout` are open. The capture token may only create dumps and upload media. The MCP token opens only `/mcp`. The admin routes need their own token and do not exist when it is unset. Rechecked live: anonymous `/media/:id` returns 401 for all 51 files.

## Article and link fetching

Node pins each connection to the address it checked. The Worker runtime ignores a custom lookup, so that cannot be copied. The Worker uses three layers: the same URL and address rules as Node (no private, loopback, link-local, `.internal`, `.localdomain`, single-label names, or a trailing dot), a DNS-over-HTTPS lookup where every answer must be public and any failure blocks the fetch, and Cloudflare's own refusal to connect to private ranges. Redirects are followed by hand and each hop is checked again. The 2 MB limit is applied while streaming. Six tests cover it.

## Gaps and differences

| Gap | Effect | Status |
| --- | --- | --- |
| Request body cap: Node allows 250 MB on `/api/*`; Cloudflare allows 100 MB per request | Files over 100 MB must use the staged upload (`/api/uploads`) | by design; check with a 60 to 90 MB file |
| Live events (`/api/events/stream`) use a different mechanism | same events, possibly different timing | acceptable; not seen in the walk |
| Display and model copies of images are regenerated | not byte-identical to Node's | by design |
| HEIC photos: tiled ones (every iPhone photo above 12 MP) convert up to 64 MP one tile at a time; an untiled HEIC above 20 MP, or any file above 32 MB, is refused with a clear message | Node accepts 64 MP | converted and tested at 24 MP and 48 MP in workerd; **real iPhone 24 MP and 48 MP photos to check against the real memory limit** |
| Audio over 24 MB is cut at quiet points then transcribed in pieces; unsupported formats fail clearly | Node uses ffmpeg | **unproven beyond 5 minutes**: real check with a 15-minute note |
| Link-preview cache is per isolate | a repeat may refetch | harmless |
| Connection pinning for fetches (above) | weaker in principle than Node | mitigated by the three layers; real-account check with a blocked address |
| `wrangler dev` Durable Object keeps an internal `__miniflare_do_name` table | ignored by move and backup | none |
| Chat (`/api/chat`) | covered by tests with fake models; no live model run here | real-account check |

## Only provable on a real Cloudflare account

The 100 MB request cap, the 128 MB memory and CPU limits on large audio and images, Cloudflare's own DNS and private-range behaviour, DNS-over-HTTPS reachability from Cloudflare, real iPhone behaviour (Safari, Shortcut, Home Screen), the scheduled backup actually firing at 03:17 UTC, and a full 15-minute voice note sent to the real transcription model. Each has a line in step 7 of `docs/cloudflare-deploy-guide.md`.

The public copy (`aber-public` Worker, nightly 03:47 UTC export) is not part of the private app's parity. It is a separate Worker that only reads the published file. See "The public copy" in `docs/cloudflare-deploy-guide.md`.
