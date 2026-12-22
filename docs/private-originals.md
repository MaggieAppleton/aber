# Private originals and the privacy check

Everything that leaves the owner's login (signals, theories, search, MCP reads, agent jobs, chat, the public export) must be safe to publish. New text is checked first. The original stays private.

## Flow

1. Capture (app, MCP `aber_capture_dump`, chat) stores the raw text only in `private_originals`. `dumps.text` is `''` and `dumps.privacy_state` is `pending`. A dump with no text is `clean` at once.
2. The `transcribe` and `process_dump` handlers, and `processDump` itself, call `ensureClean` (`server/src/agents/jobs/privacy-gate.ts`). Transcripts are saved `pending` the same way (`saveTranscript`, opt out with `checked: true` for evals).
3. `assessText` (`agents/jobs/privacy.ts`): Jev judges seven questions (name, criticism, contact, secret, health, money, unreleased). At or below 0.1 the text is clean. Otherwise gpt-6-luna makes the smallest rewrite and Jev checks it again (at most 0.5). Fetched public articles are never rewritten.
4. Result, applied by `applyVerdict` (`tools/privacy.ts`):
   - `clean`: text written as is, original dropped.
   - `cleaned`: cleaned text written, original and findings kept in `private_originals`.
   - `unsure` or any failure (model down, missing key, bad JSON): `privacy_state='held'`, row in `privacy_holds` (`reason` `unsure` or `check_failed`), nothing is processed. The Briefing "Privacy" group shows the original and proposal; the owner can accept, edit, keep the original, or check again (`resolvePrivacy`, person-only). Resolving releases the dump to processing.
   - Budget pauses leave the text `pending`; the job retries.
5. States: `unchecked` (data from before this existed), `pending`, `clean`, `cleaned`, `held`, `approved` (owner kept the original; the stored original is dropped because `text` now holds it).

The check cannot be skipped by `JEV_*_MODE`. Its Jev runs withhold the text from the stored trace and sit outside any dump's visible runs.

## Who can read the original

Only `private_originals` and `privacy_holds` hold raw text. They are read by the app's own routes for the signed-in owner (`/api/world` `privacy`, `originalText` on `/api/dumps*`). No tool, MCP read, agent tool or export reads them. A test sweeps every other table for a planted name.

## API for the existing-data cleanup ("Propose redactions")

From `server/src/tools/privacy.ts`:

- `keepOriginal(db, { ownerId, kind, id, text, findings?, actor?, field? })` stores an original once; a second call never replaces the first.
- `readOriginal` / `restoreOriginal(db, { ownerId, kind, id, field? })` returns it, for a per-item restore.
- `cleanExistingText(db, { ownerId, kind: 'dump' | 'transcript', id, dumpId, cleaned })` keeps the current text as the original, writes the cleaned text, sets `privacy_state='cleaned'` and logs an event with the cleaned text only. Transcript ids are `<dumpId>:<mediaId>`.
- For other text (signal gists, theory prose) call `keepOriginal` with your own `kind` and `field` before overwriting; the table is keyed by owner, kind, id and field.
- Media originals (images, audio) are not text: keep the file private (served only behind login, never exported) and store a cleaned copy beside it.

Never modify `private_originals` rows by hand; use `restoreOriginal` and write the text back with an event.

## What is not covered

- Directly typed theory, signal and prototype text (`editSignal`, `writeTheory`, `editTheory`...) and chat-agent drafts do not go through the check. Agent drafts made by processing derive from cleaned text.
- Chat: the latest message is cleaned before the model sees it. Earlier turns come from the browser as typed.
- Audio and video are never cleaned or checked: they stay private (`media.privacy_state='private'`). Images are checked, see below.
- `scripts/import-next-notes.ts`, `seed` and demo seed insert dumps directly with `privacy_state='unchecked'`.

## Worker port

The Worker (`app/worker`) has no processing yet. Migration 0004 is generated into it by `scripts/gen-migrations.mjs`. When it adds processing it must: store raw text only in `private_originals`, call the same `ensureClean` before reading a dump, never read `private_originals` or `privacy_holds` outside the owner's routes, hold on any failure, and keep the check's Jev runs out of visible traces.

## Accuracy set

`npx tsx evals/privacy.ts` runs 23 made-up cases with the real models (calibrated to the rubric from the existing-data review: names alone are fine, redact criticism and truly sensitive material). Last run: 21 of 23 as expected, 0 misses, 2 harmless false positives (mild remarks, held for review), 6 held, spend about $0.003.

## Images

New images are private until a cheap vision model (gpt-6-luna) has looked at them. No pixels are edited. `media.privacy_state`: `pending` (new image), `public` (judged safe, or the owner chose it), `private` (risky, or the owner chose it; audio, video and files start here), `held` (unsure or the check failed; private until the owner decides), `unchecked` (older media, treated as private).

1. Capture and upload set the state (`initialMediaState`). Images are `pending`, everything else `private`.
2. `ensureClean` also checks every `pending` image of the dump (`assessImage` in `agents/jobs/image-privacy.ts`, applied by `applyImageVerdict` in `tools/image-privacy.ts`). The model returns `safe`, `private` or `unsure` with categories (name, handle, message, face, criticism, secret, personal) and a one-line reason. A "safe" that names a category becomes `unsure`. Any failure is `check_failed`. Both are held.
3. A held image blocks processing of its dump, like held text. The Briefing "Privacy" group shows the image and what the check saw; the owner picks Keep private, Make public, or Check again (`resolveImagePrivacy`, person-only).
4. Only `public` images reach a model (`modelImages` in `process-dump.ts`), so text read from a private image cannot become a signal. Use `publicImages(db, ownerId)` for anything that publishes media. The public snapshot currently exports no media.
5. The reason and categories can quote names, so they live only in `image_checks`, read by the app's own routes (`imagePrivacy` in `/api/world`). Agent traces hold the verdict only.

Images attached only to a prototype (not a dump) are never checked and stay `pending`, which is private. The Worker has no processing yet; it must run the same check before reading an image and treat every state but `public` as private.

Accuracy set: `npx tsx evals/image-privacy.ts` renders 11 made-up screenshots (fake people and keys) and runs the real model. Last run: 11 of 11 as expected (4 safe, 7 sensitive including a prompt-injection screenshot), 0 misses, 0 false positives, spend about $0.0014.
