# Aber on Cloudflare: deploy guide for Maggie

You do not need to know about servers. Cloudflare runs Aber for you: no machine to look after, no Tailscale, no Docker. This guide takes you from "nothing" to "Aber runs on Cloudflare and the old app is switched off".

**Who does what.** Steps marked **You** need your hands (money, passwords, your phone). Steps marked **Agent** can be done by a coding agent working in this repo. Where an agent runs a command, it runs exactly the one shown.

Run every command from the `app/` folder of the repo (`cd app`).

Before the real day, read "What can go wrong" at the end once.

## The plan in one picture

1. Pay for Cloudflare Workers Paid (about $5 a month). **You**
2. Sign in to Cloudflare from the terminal. **You**
3. Create the two storage buckets. **Agent**
4. Put the secrets (AI keys and passwords) in. **You** for the AI keys; **Agent** for the rest
5. Deploy a **test copy** and fill it with made-up notes. **Agent**
6. Try the test copy on your phone. **You**
7. Run the real-account checks, including a 15-minute voice note. **Agent**, you listen
8. Move your real data. **Agent**
9. Point your Shortcut and agents at the new address. **You** (Shortcut), **Agent** (agents)
10. Switch the old app off. **You**

Nothing in steps 1 to 7 touches your real notes. The old app keeps working the whole time.

## 1. Subscribe to Workers Paid (You)

The free plan is too small (it caps how long a job may run and how much storage Aber may use).

1. Go to <https://dash.cloudflare.com> and make an account if you have none.
2. Left menu: **Workers & Pages**, then **Plans**, then choose **Workers Paid** ($5 a month, plus small usage charges; Aber's own use is a few cents a month). Add a card.
3. Left menu: **R2 Object Storage**, then **Subscribe** (it asks for a card, the free allowance is 10 GB, far more than Aber's 21 MB of media today).

## 2. Install the tools, then sign in from the terminal (You)

Install the exact pinned versions first, so `npx wrangler` uses the Wrangler this repo was tested with instead of downloading whatever is newest:

```
npm ci
npx wrangler --version
```

It should print `4.173.1`. Then sign in:

```
npx wrangler login
```

A browser tab opens. Click **Allow**. The terminal says "Successfully logged in". Check with:

```
npx wrangler whoami
```

It prints your email and account name. This login lives on your Mac only; an agent working on your Mac can use it too, which is why it should only be an agent you trust.

## 3. Create the two buckets (Agent)

One holds your photos and voice notes, the other holds daily backups. They are kept apart on purpose, so a mistake in one does not damage the other.

```
npx wrangler r2 bucket create aber-media
npx wrangler r2 bucket create aber-backups
```

## 4. Put in the secrets

A secret is a password the Worker needs. Cloudflare stores them encrypted. You type each value once; nothing is saved in git. Each command asks "Enter a secret value:" and you paste.

Make four random values first. **Agent**, or you in the terminal:

```
openssl rand -base64 48   # session secret
openssl rand -base64 32   # login token: what you type to sign in
openssl rand -base64 32   # capture token: lives inside your iPhone Shortcut
openssl rand -base64 32   # MCP token: what agents use
```

Save all four in your password manager straight away. If you lose the login token you can set a new one with the same command.

Then, one at a time:

```
npx wrangler secret put ABER_SESSION_SECRET -c worker/wrangler.jsonc
npx wrangler secret put ABER_LOGIN_TOKEN -c worker/wrangler.jsonc
npx wrangler secret put ABER_CAPTURE_TOKEN -c worker/wrangler.jsonc
npx wrangler secret put ABER_MCP_TOKEN -c worker/wrangler.jsonc
```

**You** paste your own AI keys (an agent should never see them). Make each key in the provider's website, used only for Aber:

```
npx wrangler secret put OPENAI_API_KEY -c worker/wrangler.jsonc
npx wrangler secret put ANTHROPIC_API_KEY -c worker/wrangler.jsonc
npx wrangler secret put TYPESAFE_API_KEY -c worker/wrangler.jsonc
```

Spending stays capped by `DAILY_SPEND_CAP_USD` (5 dollars a day unless you set it otherwise).

For now do not set `AGENT_MODE`. Use `fake` while testing with made-up data so no AI calls are paid for:

```
npx wrangler secret put AGENT_MODE -c worker/wrangler.jsonc    # type: fake
```

Your time zone: open `worker/wrangler.jsonc` and check `ABER_TIMEZONE` (it is `Europe/London`). It decides how "09:30" and "Yesterday" show.

The first deploy (next step) is what creates the address. After that you must tell the Worker its own address (see step 5).

The secrets are created before the first deploy, so wrangler may ask "There doesn't seem to be a Worker called aber. Do you want to create a new Worker?" Say **yes**.

## 5. Deploy a test copy with made-up data (Agent)

```
npm ci
npm run worker:deploy
```

At the end it prints an address like `https://aber.YOURNAME.workers.dev`. Tell the Worker that address, without `https://`:

```
npx wrangler secret put ABER_ALLOWED_HOSTS -c worker/wrangler.jsonc    # type: aber.YOURNAME.workers.dev
```

Now check it is alive and locked:

```
curl https://aber.YOURNAME.workers.dev/healthz       # should say ok
curl -i https://aber.YOURNAME.workers.dev/api/world  # should say 401 (locked)
```

Fill it with a few made-up notes:

```
ABER_LOGIN_TOKEN='<your login token>' node worker/scripts/seed-local.mjs https://aber.YOURNAME.workers.dev
```

## 6. Try it on your phone (You)

1. On the phone, in Safari, open `https://aber.YOURNAME.workers.dev/login#<login token>` (type or paste it; the part after `#` never leaves the phone).
2. The page signs you in and shows the app. You do this once per device. You should see "Since you last looked" and the made-up notes.
3. Tap **Dump or ask**, type a note, send it. It should appear in Dumps.
4. Add a photo to a dump. It should show.
5. Add to Home Screen (Share, **Add to Home Screen**) if you like.
6. Build the Shortcut from `docs/hosting-guide.md` step 8b, with the new address and your capture token. Share a link to it. It should say "Dumped".

If something looks wrong, stop and tell an agent what you saw; nothing real is at risk yet.

## 7. Real-account checks (Agent, with you listening)

These cannot be proven on a laptop. They are the checks that matter before real data goes in. Set `AGENT_MODE` back to real use first:

```
npx wrangler secret delete AGENT_MODE -c worker/wrangler.jsonc
```

(Test copy only, made-up data. Costs are small and logged in the app.)

1. **A full 15-minute voice note.** Your notes run 1 to 15 minutes, but nothing longer than about 5 minutes has ever been transcribed in the trials. Record a made-up 15-minute note (read an article aloud). Send it through the Shortcut or the app. Expected: a transcript with the beginning, middle and end all there, in order, with no missing stretch around the seams (the Worker cuts long audio at quiet points). The cost at the trial rate is about 7 cents. Also check how long it took and that the dump status ends as done and not failed. Try a 5-minute and a 1-minute note too.
2. **A big file.** Upload a 60 to 90 MB video or audio file. Cloudflare refuses anything over 100 MB in one request; Aber uses a staged upload for large files, which should show as normal.
3. **Big HEIC iPhone photos, from a real iPhone.** Take one at 24 MP (the default on iPhone 15 and later) and one at 48 MP (Settings, Camera, Formats, turn on HEIF Max), both landscape and portrait. Send each through the app (the browser upload) and through the Shortcut. Expected: each shows upright with the right colours, opening `/media/<id>?original` gives back the untouched file, and asking the model about it describes it. Watch the Worker's logs and the dashboard for "exceeded memory" or a CPU-time error: the conversion was measured on a laptop, never against the real 128 MB limit, and a 48 MP photo takes a few seconds of CPU.
4. **A link.** Dump a real article URL. The title and text should be fetched. Then try a link to an address that must be refused (for example `http://169.254.169.254/`); it must fail, not fetch.
5. **Login on every route.** Without signing in, open `/`, `/api/world`, `/api/dumps`, and `/media/<any id>`: all must say 401 or ask you to sign in.
6. **Time zone.** A note you made at, say, 9:30 shows as 09:30.
7. **Backup.** See "Backups and restore" below: make one by hand and restore it on the test copy.
8. **Cost of the day.** Look at the day's spend in Aber and in the OpenAI and Anthropic dashboards. They should agree roughly.

## 8. Move your real data (Agent)

Do this only after steps 5 to 7 went well. The old app can keep running while you do it. The script reads a **copy** of your data folder; it never writes to the original.

1. Close the old app's writing for a moment. Simplest: make a consistent copy while the old app runs:

   ```
   mkdir -p /tmp/aber-move/media
   sqlite3 ~/aber-data/aber.db ".backup /tmp/aber-move/aber.db"
   cp -R ~/aber-data/media/. /tmp/aber-move/media/
   ```

2. Make the move password (a short-lived secret). Make a value with `openssl rand -base64 32`, then:

   ```
   npx wrangler secret put ABER_ADMIN_TOKEN -c worker/wrangler.jsonc
   ```

3. Practice run (sends nothing, prints counts):

   ```
   export ABER_ADMIN_TOKEN='<the value>'
   node worker/scripts/aber-move.mjs import /tmp/aber-move --url https://aber.YOURNAME.workers.dev --dry-run
   ```

4. The test copy holds made-up notes, so replace them with the real ones (a safety backup is taken first):

   ```
   node worker/scripts/aber-move.mjs import /tmp/aber-move --url https://aber.YOURNAME.workers.dev --replace
   ```

   Expected last lines: "every table matches, row for row", "sizes and SHA-256 all match", "Move verified." If it says anything else, nothing is half-moved: the move is all or nothing. Stop and tell an agent.

   What it keeps: every id, date, text and attachment. What it does not do: it queues no jobs, so nothing is re-processed and nothing is charged. Running it again is safe.

5. Prove it again later, any time:

   ```
   node worker/scripts/aber-move.mjs verify /tmp/aber-move --url https://aber.YOURNAME.workers.dev
   ```

6. Open the app on your phone and laptop and look at things you know: a recent note, a photo, a theory.
7. **Remove the move password** straight away, then delete the copy:

   ```
   npx wrangler secret delete ABER_ADMIN_TOKEN -c worker/wrangler.jsonc
   rm -rf /tmp/aber-move
   ```

8. Take a first real backup now (see below).

## 9. Point your agents and Shortcut at it

**You**: edit the Dump Shortcut's address to `https://aber.YOURNAME.workers.dev/api/dumps`. Keep the capture token. Send one test note.

**Agent**: change the MCP server address in each agent's settings to `https://aber.YOURNAME.workers.dev/mcp` with the header `Authorization: Bearer <MCP token>`. Check with:

```
ABER_MCP_TOKEN='<MCP token>' node worker/scripts/mcp-check.mjs https://aber.YOURNAME.workers.dev
```

## 10. Stop the local app (You, last)

Only after steps 8 and 9, a day of normal use, and a good backup. Stop the Node app the way you normally do. Leave `~/aber-data` where it is for a few weeks as one more backup, and then keep one final export (below).

## Backups and restore

**Every night at about 03:17 UTC** Aber saves a full copy of all notes into the `aber-backups` bucket and copies each media file once. Backups older than 35 days are removed, but the newest 7 are always kept. This is the first line of defence.

A second line sits underneath: Cloudflare keeps 30 days of point-in-time history for the database. It does not cover media files, and it is a rescue, not the main plan.

To use backups an agent needs the admin token again (set it, use it, delete it, as in step 8).

```
export ABER_ADMIN_TOKEN='<value>'
A='Authorization: Bearer '$ABER_ADMIN_TOKEN
U=https://aber.YOURNAME.workers.dev/api/admin
curl -X POST -H "$A" $U/backups          # make a backup now
curl -H "$A" $U/backups                  # list them (newest first)
curl -X POST -H "$A" -H 'content-type: application/json' -d '{"id":"<id from the list>"}' $U/restore
```

A restore checks the backup is not damaged, brings back any media file that is missing, takes a safety backup first, and then replaces the data. If a file is missing from both buckets it stops and changes nothing.

**Your own copy on your Mac.** This brings everything back as a normal Aber data folder the old app can open:

```
node worker/scripts/aber-move.mjs export ~/aber-export --url https://aber.YOURNAME.workers.dev
ABER_DATA_DIR=~/aber-export npm start       # the Node app, if you ever need it
```

Do this monthly while you are getting comfortable.

## What can go wrong

- **"401" at /login after pasting the token**: you pasted a different token, or `ABER_ALLOWED_HOSTS` is missing or has `https://` in it.
- **Deploy asks to create the Worker**: say yes.
- **Move says the Worker already holds data**: add `--replace`.
- **Move says "breaks foreign key links"**: the copy is damaged; make a fresh copy. Nothing was changed.
- **A voice note stays "processing"**: look in the app's activity; the job retries. Over about 24 MB audio is split; unsupported formats say so clearly.
- **You lose a token**: set a new one with the same `secret put` command; old sessions stay valid until the session secret changes.
- **Spend looks too high**: lower `DAILY_SPEND_CAP_USD`, or delete the AI keys to stop all AI work at once.

## Cost

Workers Paid $5 a month, R2 free up to 10 GB, AI usage as before (about $0.0045 a minute for voice, plus the models for the rest). A 15-minute note is about 7 cents to transcribe.

## What is already proven locally, and what is not

Proven on a copy of the real data in a local Worker: counts and every row match, media checksums match, backup then restore reproduces it, the export opens in the Node app and returns identical answers, and every page and data route needs a login. Only the checks in step 7 need the real account. See `docs/cloudflare-parity.md` for the full comparison.
