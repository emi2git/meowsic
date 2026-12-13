# Meowsic on Cloudflare (`cloud/`)

The Mac's FastAPI + SQLite server, rebuilt as one Cloudflare Worker on the **free plan**:
Worker (thin storage / API, no heavy work) + **D1** (metadata) + **R2** (files) + alerts and access requests on `/admin` (email optional, off by default)
+ **Turnstile** (request access) + a **cron** trigger. The web app (`web/`) is unchanged apart from three small edits:
it talks to the same `/api` paths and gets the same JSON. AI jobs stay on the Mac (`mac/helper.py`);
score editing runs in the browser (Pyodide engine). The Mac side (`mac/`: helper, exporter, backup) is merged here.

User steps (accounts, resources, secrets): **[SETUP.md](SETUP.md)**. Nothing here is deployed yet.

## Architecture
```
iPhone / iPad / Mac browser ── PWA (web/, unchanged ES modules, sw.js)
        │ https://<your host>   (one origin: app, /api, /admin, /request-access)
        ▼
Cloudflare Access (Google login, policy = named emails)  ── Bypass: /request-access, /api/request-access
        │                                                 ── Service Auth (service token): /api/mac/* → signed JWT, verified by the Worker
        ▼
Worker  src/index.js   (run_worker_first: every request, pages too, passes it)
  ├─ auth.js      verify Cf-Access-Jwt-Assertion (RS256, JWKS cache, aud / iss / exp) + D1 users allowlist
  ├─ devices.js   device cookie mz_device, visit log, new-device alert (kept on /admin; email only if set up)
  ├─ access.js    request access (Turnstile, rate limits, uniform reply) + signed single-use Approve / Reject
  ├─ admin.js     admin data + actions: JSON for the app's Admin screen (/api/admin/*) and the server pages (/admin/*)
  ├─ library.js   items, tags, plays, ink, settings, backup export, feedback, failures (D1)
  ├─ scores.js    MusicXML in R2 with ETag / If-Match (412), history copies, 24 h Undo
  ├─ files.js     pages / files / sung audio from R2 (range, ETag), sheet upload (type sniffing, size caps)
  ├─ editsafe.js  edit sessions (423 lock, 2 min), Edit notes drafts
  ├─ undo.js      Activities + 24 h Undo for the writes above; daily Final
  ├─ jobs.js      job queue as the app sees it (create / list / cancel / upload / retry)
  ├─ mac.js       /api/mac/*: the Mac helper (claim with lease, inputs, results, done / failed) + backup scope
  ├─ maconly.js   501 answers for what still needs the Mac or the browser engine
  └─ meter.js     the R2 meter: every R2 call counted in D1 before it runs, refused past the caps (never pay)
        │
        ├─ D1  "meowsic"        migrations/0001_init.sql, 0002_r2_meter.sql
        └─ R2  "meowsic-files"  (private, Standard class; only through the Worker's metered binding)
```

Why one Worker with static assets instead of a separate Pages project: one origin (cookies, `/api` same-origin, one
Access application), and `run_worker_first` lets the Worker check sign-in and set the security headers on every
response, the app shell included. Static assets on Workers are free like Pages.

Load speed (every request through Access + the Worker costs ~120–350 ms from the devices): the app's service worker
serves the shell **cache-first** (`web/sw.js`: every app file precached at install, `SHELL_FILES` + `BUILD` made by
`scripts/web-shell.mjs`), so a warm launch sends only the page check, `/sw.js`, `/api/health` and the library calls;
`index.html` has a `<link rel="modulepreload">` per module (same script), so a cold load fetches the 69 modules at
once instead of 6 import levels one after another. `asset()` gives vendor/ (osmd, piano, Pyodide), fonts and icons
`Cache-Control: private, max-age=31536000, immutable`; the page, `sw.js`, JS / CSS and the manifest `no-cache`; every
static file still passes the sign-in and gets the security headers. A deploy reaches the devices on their next launch:
the changed `sw.js` installs, takes over, and `update.js` reloads once (`/api/health` shell / sha ≠ the page's stamp).

Free-plan limits it is built for: 10 ms CPU per request (no image / XML processing in the Worker; the library list
and the backup export are cached as JSON in R2 `cache/` and rebuilt only when a write bumps `cloud_meta.gen`),
100 MB request bodies (uploads capped at 60 MB per sheet upload, 25 MB per page, 80 MB per audio file),
100 k requests / day, D1 5 M rows read / 100 k written per day, R2 10 GB (the library's files are ~3.5 GB).

## Never pay: the R2 meter (`src/meter.js`, SETUP.md "Never pay")
R2 is the only usage-billed part of the (Free plan) account. Meowsic's caps: **7 GB stored, 400,000 Class A and
4,000,000 Class B ops per UTC month** (Emi Xiao Yang, same account: 2 GB / 100 k / 1 M; the free tier is 10 GB / 1 M / 10 M).
- `index.js` `fetch` / `scheduled` replace `env.FILES` with `meteredBucket()` before anything runs (`withMeter`);
  `scripts/check-r2.mjs` (in `npm test`) fails if an entry point does not, on presigned / S3 URLs, r2.dev, Infrequent
  Access. Puts are always `storageClass: 'Standard'`.
- Ops: get / head = Class B; put / list / delete / multipart create, part, complete, abort = Class A (DeleteObject and
  abort are free at Cloudflare; counted anyway). Each is reserved in D1 `r2_usage` (row per month) by one conditional
  upsert that fails past the cap: the op then never runs (Class A → 507 `{budget: 'writes', resetAt}`, Class B → 503
  `{budget: 'reads', resetAt}`). Reservations come in blocks of 1 (A) / 2 (B: head + get of a page view) per request;
  what a request did not use is given back at its end (`settle`), so the count is exact; a lost give-back only over-counts.
- Bytes: a put reserves (new − old size) in `r2_stored` before it runs (old size from this request's list / head / get,
  else one head); past 7 GB → 507 `{budget: 'storage'}`, nothing written; a failed put gives it back; deletes subtract.
  The daily cron re-counts from a full R2 list (`reconcile`, `drift` = counted − listed). The exporter's direct
  uploads are added by the exporter (`--meter-d1`).
- D1 writes: ~1 per request that touches R2 (blocks), well under 100 k / day.
- Used-up reads don't break the library: `/api/backup` (the list) is built from D1 when the R2 cache can't be read;
  `/api/health` carries `notice` and the app shows it as a toast; API errors with `budget` are toasts too.
- `/admin` shows the meter; `GET /api/admin/usage` → `r2`; the backup reads it at `GET /api/mac/backup/meter`.

## Security
- **Sign-in, two locks**: Access stops strangers; the Worker verifies the Access JWT itself (RS256 against
  `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, cached 10 min, refetched once on an unknown `kid`;
  `aud` = the app's AUD tag, `iss` = the team URL, `exp` / `nbf` ± 60 s) and requires an `active` row in D1 `users`.
  Revoking in D1 works at once. Admin = `role='admin'`; the owner's row is added at setup (SETUP.md 2.5), and `OWNER_EMAIL` /
  `ADMIN_EMAIL` are wrangler secrets: no address is in the repo (public), and the Worker answers 503 until both are set.
- **Dev keys** only when `ENVIRONMENT="dev"` (only in `[env.dev]`) **and** the host is localhost / 127.0.0.1;
  dev config on any other host refuses everything. Turnstile test secrets pass only in dev.
- **Request access** is the only open path: Turnstile checked server-side, 5 / IP / hour + 30 / day overall, 4 KB body
  cap, identical reply whether the email is known or not. Approve / Reject links carry an HMAC-signed, single-use
  (nonce cleared in the same UPDATE), 7-day token; opening the link needs the admin's sign-in and only shows buttons;
  the change is a same-origin POST. Approve does not touch Cloudflare's API (no API token in the Worker): the page
  shows the one manual step (add the email to the Access policy) and a ready-to-copy invite.
- **Admin screen in the app**: `#/admin[/requests|users|devices|mail]` (`web/js/views/admin.js`), a side menu entry under
  Account (iPhone: More → Account) shown only to admins (health `user.admin`), with the waiting count on it. It reads
  `GET /api/admin/{usage,requests,users,devices,mail}` and changes with JSON `POST /api/admin/{requests,users,devices}`:
  every one needs an admin (`needAdmin`) and passes the /api write checks (Origin = PUBLIC_ORIGIN, JSON only, per-user
  caps); the same owner guards as the forms (`admin.js` `userAction` / `deviceAction`). A browser page load of `/admin`,
  `/admin/requests|users|devices|mail` (Sec-Fetch-Mode navigate) is sent on (303) to `/#/admin…` (a mail's
  `?device=` link keeps the highlight); `/admin/decide` (the signed one-time link), the form POSTs and non-browser
  fetches still get the server pages, which use the app's colours (light / dark). The service worker never answers
  `/admin…` or `/signout` page loads.
- **Mail**: off by default (production runs on workers.dev, which has no Email Routing): every alert / request is kept
  in D1 `email_log` and shown at `/admin/mail`; `GET /api/admin/badge` (admins) gives the app's header badge
  `{requests, newDevices, total}` (pending requests + devices first seen since the admin last opened `/admin/devices`;
  one read, no writes). Mail is sent only if an `EMAIL` binding + `MAIL_FROM` are added (SETUP "Email (optional)").
- **Devices**: random 128-bit id in `mz_device` (HttpOnly, Secure, SameSite=Lax, 400 days), bound to the Access sign-in
  session (`auth.js sessionOf`: a hash of the Access token's `sub` + `iat`). Rows are made only on a top-level page load;
  API calls without a known cookie are served but write nothing; a page load without a cookie reuses the user's row with
  the same UA + IP from the last 24 h. Every device / visit write counts in the user's daily write cap. New device → an
  alert (on `/admin`, mailed only if email is set up) with who / where / device / time and a revoke link; at most 5
  alerts per user and 20 overall per hour. **Revoke** refuses that cookie, that Access session (also without the
  cookie; the HTML 403 clears the site's cookies, Access's too, so the browser must sign in with Google again) and the
  same UA + IP for that user for 30 days. It is not a lockout of the person (a new Google sign-in from another browser /
  network is a new device, with an alert): **full lockout = revoke the user + remove them from the Access policy**.
- **Mac helper**: bearer token, only its SHA-256 is a secret (`MAC_HELPER_TOKEN_SHA256`, `MAC_BACKUP_TOKEN_SHA256`),
  constant-time compare, separate scopes, bad tokens rate limited per IP; inputs readable only while the job's lease is
  held; results limited to fixed names, sniffed types and sizes per job kind.
- **Before routing** (`index.js preflight`): any var still holding `REPLACE_` → 503 (fail closed); production
  answers only the host of `PUBLIC_ORIGIN` (else 421; no `PUBLIC_ORIGIN` → 503); raw paths with `%2f`, `%5c`,
  `%2e%2e`, `%00`, a backslash or `.` / `..` segments → 400. The open Worker paths are exact matches
  (`/request-access`, `/api/request-access`: GET = the Turnstile site key, POST = a request); anything else below them
  needs sign-in. The request page itself is static (`web/request-access/`, served without the Worker; headers from
  `web/_headers`): SETUP "Known risk: request flooding".
- **Owner** (`OWNER_EMAIL`): cannot be revoked, and only the owner can revoke the owner's devices. No role changes in
  the UI (admins are made in D1 only).
- **Request access**: the overall daily cap counts only new requests that passed Turnstile (an email already a user
  or already waiting is a no-op before any counter); Turnstile's `hostname` must
  be this site's; links in the requester's note are defanged (`hxxp`-style: `[:]//`, `[.]`) in the admin mail.
- **Per-user caps**: 3000 writes and 1.5 GB uploaded per user per day (429), so one account cannot use up the free
  plan's D1 writes for everyone.
- **Sign out** (side menu → Account, iPhone More → Account; cloud only): an in-app confirm, then a same-origin form POST to `/signout` answered with `Clear-Site-Data: "cache",
  "cookies", "storage"` (offline copy, drafts, settings, SW caches gone from the device), then Access logout.
- **Headers**: CSP everywhere (app: `script-src 'self'` + SHA-256 hashes of index.html's two inline scripts, computed
  at serve time; `'wasm-unsafe-eval'` for Pyodide; no `unsafe-eval`, no inline scripts otherwise; `frame-ancestors
  'none'`), HSTS, nosniff, `X-Frame-Options: DENY`, `Referrer-Policy: same-origin`, COOP. Item files: fixed types,
  `sandbox` CSP, unknown types as attachments, no paths outside the item.
- **Escaping**: every server-rendered page escapes all values (`html.js esc`); titles from Facebook / YouTube, emails and
  user agents never reach HTML unescaped.
- **Security review 2026-12-12 (F1–F12, `test/secrev.test.js`)**: every `/api` write needs Origin = `PUBLIC_ORIGIN`
  (or `Sec-Fetch-Site: same-origin`) and JSON (multipart only on `/api/sheets`, `/api/jobs/upload`; MusicXML only on
  `…/musicxml`; text/plain only on `…/editsession/end` for sendBeacon) and a Content-Length; request access checks
  Turnstile before any D1 write; device rows / visits are written at most once an hour per device, never on API GETs;
  D1 quotas (`quota.js`: ink 512 KB / page, 4 MB / item, numeric pages; settings 16 KB each, 1 MB in all; draft ops
  1 MB; 20 MB of JSON per user per day; JSON writes refused with 507 over 450 MB); `/signout` works before sign-in
  (a revoked device can still wipe itself) and revoked navigations get `Clear-Site-Data: "cache", "cookies"` plus a hash-allowed inline script that clears localStorage, Cache Storage, IndexedDB and the service worker (a `"storage"` header hangs a page load the app's service worker passes through; `sw.js` passes 401 / 403 page loads through and wipes its caches); the device pages say a device
  revoke is one browser only, held-back alerts are noted in `/admin/mail`; `/api/mac/*` outside dev needs the Access
  service-token **JWT** (verified: RS256, `aud` = `MAC_ACCESS_AUD`, `common_name` = `MAC_SERVICE_TOKEN_ID`; a
  client-sent `CF-Access-Client-Id` header is not a lock and is ignored); job params are checked in the Worker (`cleanLink`: exact YouTube / Facebook hosts, no
  userinfo / port / redirect endpoints; outputs, tags, key, voice, octave, ids); every job call and input download
  needs the claim's `X-Lease-Id`; `If-Match: *` never overwrites a score; `/api/tags/set` and `/api/items/version`
  honour the 423 lock; `'wasm-unsafe-eval'` only on `/js/engine/*` and `/vendor/pyodide/*`; uploads carry the app's SHA-256 (the Worker does not hash big files; R2 and the helper check it).
- **Logs**: the Worker never logs bodies; errors log only their kind and the path shape (ids replaced). No lyric text.

## Endpoint table (every `/api` call in `web/js`, classified)
**(a) in the Worker now**

| Endpoint | Notes |
|---|---|
| `GET /api/health` | `{ok, cloud: true, user, shell, sha}`; the app's store runs in its normal **server** mode (`store.cloud` = true). `shell` = the cache name in `web/sw.js`, `sha` = the optional var `BUILD_SHA` (`wrangler deploy --var BUILD_SHA:$(git rev-parse --short HEAD)`); index.html gets the same in `<meta name="meowsic-build">`, so open and Home Screen apps update themselves (`web/js/update.js`) |
| `GET /api/backup` | the store's boot (cached in R2) |
| `GET/POST /api/items`, `GET/PATCH /api/items/{id}` | PATCH: Activities + Undo (fields), view-only keys keep Last modified; `POST {fromItemId, musicxmlText}` = new version |
| `POST /api/items/version · trash · restore · purge` | purge only from the Trash; R2 files deleted |
| `POST /api/printed` | |
| `GET/POST /api/tags`, `POST /api/tags/set`, `PATCH/DELETE /api/tags/{name}` | Undo for tag changes |
| `GET/POST /api/plays` | |
| `GET /api/items/{id}/annotations[/{page}]`, `PUT …/annotations/{page}` | ink |
| `GET /api/items/{id}/pages/{n}`, `/thumb/{n}`, `/file/{rel}`, `/vocal` | R2; ETag / 304, Range; thumb = the page (or `thumbs/<id>/<n>.jpg` if the exporter made one) |
| `POST /api/sheets` | images only (JPEG, PNG, WebP, GIF, HEIC, TIFF, sniffed); PDF → 501 (needs the Mac) |
| `GET/PUT /api/items/{id}/musicxml`, `POST …/musicxml/revert` | ETag; PUT needs `If-Match` (428 / 412); revert puts back the original bytes |
| `GET/POST /api/items/{id}/editsession`, `POST …/editsession/end` | 423 lock for other writers, 2 min expiry |
| `GET/POST/DELETE /api/items/{id}/editnotes/draft`, `GET …/draft/{session}` | drafts (D1 + R2) |
| `GET/PUT /api/settings` | |
| `GET/POST /api/activity`, `POST /api/activity/{id}/undo` | 24 h Undo for: fields, trash, restore, created, musicxml; jobs: stop / trash what they made |
| `GET/POST /api/jobs`, `POST /api/jobs/upload`, `GET /api/jobs/{id}`, `POST …/cancel · dismiss` | queued for the Mac helper |
| `GET/POST /api/feedback`, `GET/PATCH/DELETE /api/feedback/{id}` | |
| `GET /api/failures`, `POST /api/failures/{id}/retry` | |
| `GET /api/admin/usage` | new, admin only (incl. `r2`: the R2 meter) |
| `GET /api/admin/{requests,users,devices,mail}`, `POST /api/admin/{requests,users,devices}` | new, admin only (the app's Admin screen) |

**(b) the browser engine (M-PY, Pyodide)** — the page answers these itself (`web/js/engine/editlocal.js`: Edit notes;
`web/js/engine/local.js`: the rest) when the store's engine mode is 'browser' (the cloud). The Worker answers
`501 {engine: true, detail}` if a page without the engine sends one: `POST /api/items/{id}/editnotes[/preview|/clip]`
(Edit notes), `POST …/simplepiano[/preview]` (Simple piano), `POST …/check` (Check bars: Looks right / Use other reading /
Mark all), `GET/POST …/lyrics[/preview]` (lyrics by hand), `GET …/score-chords` (chords from notes, the ukulele panel),
`POST …/credit` (score credits, `creditxml.py`; in the cloud only the current file, not the kept original).
Their reads stay in the Worker (`src/engineapi.js`, D1 / R2 only, no XML work): `GET …/simplepiano` (defaults; `main`
off: main note only is a Mac job) and `GET …/check` (the kept check.json with page picture urls, or `{none}`).
A save = GET MusicXML + ETag → the engine → `PUT …/musicxml` with `If-Match` (412 → the same settings made again on the
score as it is now; 423 lock respected), `X-Meowsic-What` (the Activities detail, counts only) and `X-Meowsic-Act`
(`simple-piano` · `bar-check` · `lyrics-fit` · `credit` · `edit-notes`: the Activities type and title, as the Mac's; each its own
row with a 24 h Undo). "Save as new version" = `POST /api/items {fromItemId, musicxmlText, version, note, made}`
(`made`: `simple-piano` | `lyrics-fit` adds the Mac's tag, Simple piano / Lyrics added). Check bars decisions are not
written back into check.json in the cloud (the MusicXML's own list of bars still to check is what counts). Also the XML
touches the Mac did on save: `keep_header` on PUT musicxml and the lyrics carry on revert (`scorecarry.py`) — the
engine applies them before it PUTs.

**(c) Mac jobs** — what needs the Mac's models, native tools or the network goes through the job queue (`POST
/api/jobs`, `src/jobs.js`; the Mac helper runs it, the app polls `GET /api/jobs/{id}`, `web/js/macjob.js`):

| Feature | How it is queued | Done → |
|---|---|---|
| Lyrics from a sheet | `{kind: 'lyrics', fromItemId (score), sheetId}` (423 while Edit notes holds the score) | a new version of the score (same song group, tag Lyrics added, Activities Undo) |
| Another version (arrange.py) | `{kind: 'version', fromItemId, outputs}` | new versions (as before) |
| Simple piano, main note only (music21) | the Simple piano menu's Save as new: `{kind: 'simplepiano', fromItemId, settings}` | a new `clear` version (tag Simple piano, Activities Undo); the preview leaves the main note out and says so |
| MIDI export | `{kind: 'midi', fromItemId}` (no UI: the cloud's saves don't redraw the MIDI) | `items/<id>/<id>.mid`, only if the score is still the one the Mac read (else `{stale: true}`) |
| Find chords online | Add music → Chords (Search / Enter, not per key): `{kind: 'chords', op: 'search', q, lang}` / `{op: 'fetch', url}` (hopamchuan.com, tabs.ultimate-guitar.com only) | `result.json` = the Mac endpoint's answer |
| AI tags (offline model) | `POST /api/ai/autotag {ids}`, `POST /api/ai/collections {scope, look}` → `{job}` (autotag.js / maketags.js already poll) | `result.json` = `{suggestions}` / `{groups}`; `GET /api/ai/status` → `{runsOn: 'mac'}` |
| Add sheet music from Photos | Add sheet music (cloud): `{kind: 'photos', album}` | one sheet per song (the Mac's page grouping), photo ids kept (`photo_handled`), Activities Undo → Trash |

**(d) Mac only, still 501** — `501 {macOnly: true, feature, detail}`, shown as a toast (store.js `meowsic-notice`, or
the view's own error toast). Why each is not routed:
- Manage library: `/api/organize*` (Review), `/api/sheets/{id}/split · make-sheets · unmake` (Books → sheets),
  `POST /api/items/{id}/join`, `/pages/arrange`, `/pages/{n}/trim · untrim · delete · move · title · original`,
  `/items/{id}/crops` (Fix pages): interactive editors whose every tap needs the Mac's image work (crop / trim previews,
  the original photo, OCR titles) and its clean-up state tables; through the queue each tap would wait 10–60 s for the
  helper, and a free-plan Worker can't do image work (10 ms CPU, no image library).
- `/api/completeinfo*` (Complete info), `/api/cleanup/*`, `/api/daily-cleanup/*`: one-at-a-time review queues over the
  Mac's own state tables (`info_mark`, clean-up), fuzzy matching across the whole library in Python (autofill /
  metafill); not ported. The cloud's own daily clean-up is the cron (`index.js daily`).
- `/api/photos/*` (the Mac's interactive album screen: sessions, crops, skip / unskip): the cloud adds new photos as
  sheets in one job instead (above); skip, crop and the arrangement before import are not in the cloud.
- `GET /api/chords/search · fetch` as plain GETs (the app uses `chords` jobs), `POST …/lyrics/sheet` (a Claude-only tool:
  use a `lyrics` job), `POST /api/items/{id}/sing` (use `POST /api/jobs {kind: 'sing'}`).
- `/api/versions` (same-song groups, a Claude-only tool with no UI), `POST /api/backup/import · snapshot` (replace the
  Mac's DB / copy it: the cloud has `mac/backup_cloud.py`), `POST /api/collections` (old path; the app uses `/api/ai/collections`).
- PDF uploads (PDF → page images needs the Mac's renderer; not routed yet: it would need a large-upload job kind).
- AI tags in the cloud read no page text unless a page already has OCR text (Vision OCR runs only on the Mac's files).

**In the app (cloud build)**: what needs the Mac is hidden or says so once: Manage library shows only Trash plus one
line (Check suspect songs, Complete info, Fix pages need the Mac app; their routes show the same line), a sheet's ⋯ has
no Edit pages / Crop page, Add sheet music takes photos only (no PDF), Settings has no Import backup, Activities no
Clean up now, the Keyboard beta is not listed. A removed user / revoked device sees "Access removed" (banner) on its
next API call; non-admins never call `/api/admin/badge` (health `user.admin`).

## Mac helper API (`/api/mac/*`)
As in the Build plan contract, plus details the contract left open:
- `POST /api/mac/jobs/claim {kinds}` → `{job: {id, kind, title, source, outputs, params, inputs, lease}, leaseSeconds: 300}`.
  A job whose lease ran out is claimable again (max 3 attempts; the cron then marks it failed). Every later call about
  the job (heartbeat, files, done, failed) and every input download must send `X-Lease-Id: <lease>`: a stale or other
  holder gets 409 (403 for a download).
- Params the helper reads (M-MAC `mac/README.md`): all kinds `outputs`; transcribe `url` | upload, `artist`, `tags`;
  omr `sheetTitle`, `artist`, `tags`; sing `voice`, `octave`, `bpm`, `scoreTitle`; version `sourceVersion`, `key`,
  `bpm`, `sourceUrl`, `artist`, `tags`; lyrics `fromItemId`, `sheetId`, `sheetTitle`, `scoreTitle`, `sourceVersion`,
  `key`, `bpm`, `artist`, `tags`; simplepiano `settings {level 0..100, main, staccato, grace, marks}` + the version
  params; midi `fromItemId`, `sha256`, `musicxml` (the file it read); chords `op` `search {q ≤ 200, lang auto|vi|en}` |
  `fetch {url}` (https, hopamchuan.com / tabs.ultimate-guitar.com); tags `mode autotag|collections`, `look`, `count`;
  photos `album`. The Worker checks every one (`createJob`, `aiJob`), the helper again (`clean_params`).
  Job kinds need migration `0004_job_kinds.sql` (the `job.kind` CHECK).
- Inputs (`GET /api/mac/files/<key>`, key segments URL-encoded): `score.musicxml` (sing, version, lyrics, simplepiano,
  midi; lyrics also the sheet's `page-<n>.<ext>`), `rows.json` (tags: the rows + tag list the model reads, made by the
  Worker from D1), `known.json` (photos: photo ids handled, page sha256s, the last check),
  `page-<n>.<ext>` (omr: the sheet), `upload.<ext>` (audio upload; `params.upload`). Every input has its `sha256` (for
  uploads the one the app computed with WebCrypto and sent as `X-Content-Sha256` / `X-Files-Sha256`: format-checked,
  given to R2 with the put, which refuses bytes that don't match; small sheet pages from an app that sends none are
  hashed in the Worker, up to 2 MB); the helper checks size + sha256 after the download and fails the job on a mismatch.
  Transcribe links come as `params.url` (YouTube / Facebook only).
- Heartbeat `{progress 0..1, message, stage?}` → 409 `{cancelled: true}` when the user cancelled, `{lost: true}` when
  the lease is gone.
- Result names (`PUT /api/mac/jobs/<id>/files/<name>`, raw body):

  | kind | names | checks |
  |---|---|---|
  | transcribe, version | `<version>.musicxml`, `.mid`, `.pdf` (version ∈ original, vocal, lead, duet, accomp, clear, pro, easy) | MusicXML ≤ 10 MB with `<score-partwise`; MIDI ≤ 2 MB `MThd`; PDF ≤ 30 MB `%PDF-` |
  | omr | the same + `<version>.check.json`, `<version>.check-p<N>.jpg` (Check bars data, ≤ 15 MB JPEG) | same |
  | sing | `vocal.m4a` (≤ 60 MB, `ftyp`), `vocal.wav` (≤ 95 MB, RIFF/WAVE) | |
  | tags, organize, chords | `result.json` (≤ 1 MB, valid JSON) | |
  | lyrics | `<version>.musicxml`, `.mid`, `.pdf` | as transcribe |
  | simplepiano | the same (the helper sends `clear.*`) | as transcribe |
  | midi | `score.mid` | MIDI ≤ 2 MB `MThd` |
  | photos | `page-<n>.jpg` (≤ 25 MB JPEG), `result.json` | |
- `done {result}`: transcribe / omr / version → M-MAC's shape `result.scores = [{version, title, artist, album, tags,
  key, bpm, staves, source, sourceUrl, files: {musicxml, midi?, pdf?, check?, checkPages?}}]` (file names of uploaded
  results); one new score item each (one song group; files copied to `items/<id>/<id>.musicxml|.mid|.pdf`, check data
  keeps its names). Without `scores`: one score per uploaded `<version>.musicxml`. The job's `result` = the new ids.
  sing: `result.vocal = {files: {m4a, wav?}, bpm}` → `vocalAudio` (+ `result.bpm` as `vocalBpm`).
  tags / organize / chords → `result.json` (or `result`) stored as the job result. lyrics / simplepiano → `scores` as
  version (a new version of `fromItemId`, + an Activities row whose Undo moves it to the Trash). midi → `{ids, midi}` or
  `{stale: true}`. photos → `result.json {songs: [{title, pages: [{file, photoId, sha256, takenAt}]}]}` → one sheet per
  song (pages already in the library, by sha256 or photo id, are skipped: `{ids, skipped}`).
- `failed {error}` (≤ 500 chars) → job failed + a Failed jobs row (retry from the app).
- Backup scope: `GET /api/mac/backup/tables` → `{tables: [{name, sql, rows}], indexes: [sql]}`, `…/table/<name>?after=<rowid>&limit=500` (≤ 1000, `{rows, next}`;
  rows carry `_rowid`), `…/r2?cursor=&prefix=` (1000 per page), `…/r2/<key>` (one Class B read each), `…/meter` (the R2 meter, no R2 op).

## Data mapping (Mac → Cloudflare; `mac/export_to_cloud.py`, onto `cloud/migrations` by default)
| Mac (`~/Documents/Meowsic`) | Cloudflare |
|---|---|
| `meowsic.db` tables in `server/schema.sql` (item, sheet, sheet_page, chord_chart, score, tag, item_tag, annotation, play_session, job, activity, setting, edit_session and the Clean up tables) | D1, **same table and column names** (copy rows 1:1; keep `tag` rows in rowid order: it is the tag order) |
| `feedback`, `feedback_history`, `failure`, `info_mark`, `photo_handled`, `photo_check` (made in code) | D1, same columns |
| `items/<folder>/<file>` (folder = the id; older `<id> <title>`; books `Books/<name>`) | R2 `items/<item id>/<file>` — the **file name is kept** (the rows that name files stay valid); `item.folder` may stay as it is (unused for keys) |
| `items/<folder>/.history/*` | not copied (Undo history starts fresh; history copies live in R2 `history/<id>/…` for 24 h) |
| `drafts/<item>/draft-<session>.json` (+ `.musicxml`) | D1 `edit_draft` + R2 `drafts/<item>/<session>.musicxml` (optional: drafts are short-lived) |
| `work/` (job folders), `backups/`, `history/`, `certs/`, `Meowsic.store*` | not copied |
| job table: queued / running rows | exported as `failed` (+ a log line; the Mac helper starts fresh) |
| — | new in D1: `users`, `devices`, `visits`, `access_requests`, `rate`, `email_log`, `item_file` (fill one row per R2 object: item_id, name, key, size, type, sha256), `job_input`, `job_output`, `cloud_meta` |
| — | R2 `cache/` (rebuilt), `jobs/<id>/in|out/…` (job files, removed 3–10 days after the job ends), `thumbs/<id>/<n>.jpg` (optional small page copies) |

`sheet_page.sha256` keeps blocking duplicate uploads. After an import run `UPDATE cloud_meta SET value=value+1 WHERE
key='gen'` (or any write) so the cached list is rebuilt.

## Local development and tests
```sh
cd cloud
npm install                 # dev dependencies only (wrangler, vitest, @cloudflare/vitest-pool-workers, puppeteer-core)
npm test && npm run e2e     # public-repo scan + unit tests (workerd), then headless Chrome against wrangler dev
npm run e2e:full            # the whole move on this Mac (below)
```
- `npm test`: `scripts/scan-public.mjs` (the repo is public: no personal emails, ids, hashes, keys in tracked files;
  exceptions in `scripts/scan-public.allow`), `scripts/check-r2.mjs` (R2 only through the meter), then 15 files, ~141 tests in workerd with local D1 / R2 (a fresh RSA key and
  fresh helper / backup tokens per run; owner `admin@example.com`).
- `npm run e2e`: applies the migrations to a temp folder, starts `wrangler dev --env dev --local` on a free port,
  drives headless Chrome (`/Applications/Google Chrome.app`), then kills the server and deletes the temp data.
  `SHOTS=<dir>` keeps screenshots.
- `npm run e2e:full` (`e2e/full.mjs`, ~3 min): a library made by the Mac server (`scripts/dev-server`, temp data,
  synthetic songs) → `mac/export_to_cloud.py` → `wrangler d1 execute --local` + `r2 object put --local` → `wrangler dev`
  on that state → Chrome: the songs are listed, a score and a sheet open → jobs from the app's API run by
  `mac/helper.py --once` with stub engines (transcribe by link and by upload, omr, sing → done, results open; a
  non-allowed link refused by the Worker and, slipped into the queue, by the helper; the Mac-only job kinds (lyrics, version, tags, simplepiano, midi, chords, photos) queued and run) → `mac/backup_cloud.py
  backup` → `restore` into a fresh local D1 → every table's rows + digest equal (`e2e/d1compare.py`). Fresh tokens per
  run, only their SHA-256 in the `--env-file`. `KEEP=1` keeps the temp folder.
- By hand: `npm run dev` (`wrangler dev --env dev --local`, data in `.wrangler/state`; first
  `npx wrangler d1 migrations apply DB --local --env dev`). Sign in by setting a `CF_Authorization` cookie with a JWT
  signed by a key whose public JWK set you pass as `DEV_JWKS` in `.dev.vars` (git-ignored), with `OWNER_EMAIL` /
  `ADMIN_EMAIL` (example.com) and the helper token hashes; see `e2e/lib.mjs devVars` and `freshD1` (the owner row).
- Never `wrangler deploy --env dev`: the dev config has the test keys.

## Not done yet / known gaps
- PDF → pages, thumbnails, crops, OCR titles and every Manage library tool: Mac only (501; reasons in the endpoint table (d)).
- The Photos job needs the helper's python to read the Photos library: macOS privacy (TCC) gives a launchd agent no
  Photos / Pictures access until it is granted (System Settings → Privacy & Security → Photos / Full Disk Access for
  migrate/.venv's python); without it the job fails with Photos' message. Tests use a fake album only.
- No image resizing (free plan): thumbs are the full page unless the exporter adds `thumbs/`.
- iPadOS Safari reports a Mac user agent: the dashboard shows those iPads as "Mac" (the device id still tells them apart).
- When the Access session expires, API calls fail like a network error (the app shows Offline); a reload signs in again.
- Uploads are hashed by the app, not the Worker (10 ms CPU); `web/js/views/add.js` still has to send `X-Files-Sha256` (`web/js/sha256.js filesShaHeaders`) for sheet pages over 2 MB, which are refused (428) until then.
