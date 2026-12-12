# mac/: the Mac side of Meowsic on Cloudflare

Meowsic moves to Cloudflare (Worker + D1 + R2, stream M-CF, folder `cloud/` on branch `cloudflare`). The AI jobs stay
on this Mac. This folder has the three Mac pieces. Stdlib Python 3.12 (`server/.venv/bin/python`), no new packages.
User steps (Keychain, launchd, Synology): [`SETUP.md`](SETUP.md).

| File | What |
|---|---|
| `helper.py` | Job helper. Polls `POST /api/mac/jobs/claim` (outbound only, never listens), checks the job, downloads its inputs, runs it, heartbeats, uploads results, reports done / failed. launchd: `launchd/com.emi.meowsic-mac-helper.plist` (template). |
| `run_job.py` | Runs one job with the **existing** runners (`runners.dispatch`: transcribe, omr, version; `voice.sing_runner`) in a throwaway library `<temp>/lib` (`MEOWSIC_DATA` points there). Started by the helper in its own process. |
| `export_to_cloud.py` | Migration exporter: a COPY of a data folder → D1 SQL / JSON + an R2 upload manifest; `upload` prints (default) or runs the `wrangler r2 object put` commands. First it prints its plan (objects, bytes, Class A ops, stored total vs the 7 GB cap, the month's Class A vs 400 k) and refuses past a cap (exit 2); `--meter-d1 DB` reads the D1 meter and adds the uploads to it (required with `--remote`). |
| `backup_cloud.py` | Nightly backup: D1 tables + changed R2 objects (by size + etag) → a Synology folder; `verify`; `restore` into a fresh SQLite or a LOCAL D1. Each download = 1 Class B read: it lists first, reads the Worker's meter (`/api/mac/backup/meter`), prints its plan and, when the month's reads would pass 90 % of the 4 M cap, downloads no R2 object (it backs up the D1 tables only and says so); `--max-reads N` (default 50,000) per run, the rest the next night. launchd: `launchd/com.emi.meowsic-cloud-backup.plist` (template). |
| `cloud_schema.py` | The adapter: which tables / columns go to D1, the R2 key scheme (`items/<item id>/<file name>`), the D1-safe SQL writer. |
| `common.py` | Keychain, HTTPS client for the contract, logs, lock, notifications, the live-library guard. |
| `tests/` | pytest with a fake Worker (`fake_cloud.py`, local HTTP on a free port) and stub engines (`stub_engines/`). |

## Tests
- `mac/test` (≈ 1 min; 60 tests). The real thing against `wrangler dev`: `cd cloud && npm run e2e:full`. `mac/test -k backup` for some. Temp folders only, removed afterwards.
- The real runners.py code runs with stub engines (fake `driver.py`, `omr.py`, `sing.py`; nothing downloaded); the
  `version` job runs real music21. The exporter is tested on a library made by the real server (`scripts/meowsic_dev`,
  temp data, synthetic songs). Local D1 restore and local R2 upload use wrangler 4 from the npx cache (or `$WRANGLER`):
  skipped when it is not there. The D1 schema test uses M-CF's `cloud/migrations` (`origin/cloudflare`, else the
  `meowsic-cf` worktree, else `$MEOWSIC_CLOUD_SCHEMA`), skipped when none exists.

## Safety rules (built in)
- Never `~/Documents/Meowsic`: the exporter, backup and restore refuse it (or a link to it); the helper's runner gets
  its own temp library. launchd jobs only use `~/Library/Logs/Meowsic`, `~/Library/Application Support/Meowsic`,
  `$TMPDIR` and the repo (no macOS privacy blocks). Own locks: `.mac-helper.lock`, `.cloud-backup.lock`.
- Credentials only from the Keychain. Env tokens (`MEOWSIC_HELPER_TOKEN`, …) are accepted for `127.0.0.1` / `localhost`
  only (tests). The base URL must be `https://` (plain http only locally).
- Every job input is hostile (`helper.py`): kinds from a list; params cleaned per kind (unknown keys dropped; voice /
  octave / key / bpm / versions checked); links only to allowed hosts (YouTube, Facebook; `linkHosts` in settings), no
  user:pass, no port, re-written as `https://host/path?query`; inputs: count, size per file and in all, extension, magic
  bytes (JPEG / PNG; MusicXML without `<!ENTITY`), size + sha256 after download; argv lists only, never a shell; a
  timeout per kind (transcribe 90 min, omr 45, sing 60, version 20); cancel or lease loss stops the runner (30 s grace,
  then the whole process tree is killed); the temp folder is always deleted; results only under fixed names, ≤ 95 MB.
- Never follows a redirect (`common.Client`: any 3xx is an error), so the bearer token and the Access client secret go
  only to `baseUrl`. Every job call and input download sends the claim's `lease` as `X-Lease-Id`. Links: exact host
  names (`linkHosts`), no redirect endpoints / encoded slashes / backslashes; yt-dlp runs with `--use-extractors
  youtube,facebook` (`MEOWSIC_YTDLP_EXTRACTORS`, set only by the helper). A score with an outside DTD
  (`<!DOCTYPE … SYSTEM/PUBLIC` other than MusicXML's own) or an entity is refused.
- Logs: ids, kinds, sizes, counts, timings. No titles, no lyric text, no runner messages (those go to the job log in D1,
  as on the Mac today).

## Contract details M-MAC uses (beyond the build plan; M-CF please match or tell M-MAC)
- Kinds (cloudflare-features): also `lyrics`, `simplepiano` (main note), `midi`, `chords` (Find chords online), `tags`
  (the offline tag AI), `photos` (the Photos album; never the real library in tests: `MEOWSIC_FAKE_PHOTOS` from the stub
  engines). lyrics runs `lyricsfit.lyrics_runner` like the Mac server; the others run directly in `run_job.py` (`DIRECT`).
  Limits, params and result names per kind: `helper.py` `LIMITS`, `clean_params`, `RESULT_NAMES`; `cloud/README.md`.
- Every input carries its sha256 (audio uploads too: the Worker hashes them); an input without one is refused.
- Claim answer `job`: `{id, kind, title, params, inputs: [{name, key, size, sha256}]}`; `id` matches `[A-Za-z0-9_-]{1,64}`.
  Kinds asked for: `transcribe`, `omr`, `sing`, `version`, `lyrics`, `simplepiano`, `midi`, `chords`, `tags`, `photos` (settings `kinds`).
- Inputs and params per kind:
  - transcribe: `params.url` (a YouTube / Facebook link) **or** one audio / video input (`.mp3 .m4a .aac .wav .aif(f) .flac .ogg .opus .mp4 .mov .m4v .webm`, ≤ 500 MB); `outputs` (score versions), `artist`, `tags`.
  - omr: 1–60 page inputs (`.jpg/.jpeg/.png`, ≤ 40 MB each, ≤ 400 MB in all), in page order; `sheetTitle` (shown in the score's source), `artist`, `tags` (the sheet's).
  - sing: one `.musicxml` input (the score); `voice`, `octave` (−2..2), `bpm`, `scoreTitle`.
  - version: one `.musicxml` input; `outputs`, `sourceVersion`, `key`, `bpm`, `sourceUrl`, `artist`, `tags`.
- Heartbeat body `{stage, progress, message}`; answer `{cancelled: true}` (or `status: 'cancelled'`) or HTTP 404 / 409 / 410 = stop, report nothing.
- Result files (`PUT …/files/<name>`): transcribe / version `<version>.(musicxml|mid|pdf)`; omr also `<version>.check.json`
  and `<version>.check-p<N>.jpg` (Check bars: `pages[].file` inside the JSON already uses these names); sing `vocal.m4a`, `vocal.wav`.
- `done {result}`: score jobs `{scores: [{version, title, artist, album, tags, key, bpm, staves, source, sourceUrl,
  files: {musicxml, midi?, pdf?, check?, checkPages?}}], message}` (credits and the drawn title are already in the
  MusicXML: the runners' `save_outputs`); sing `{vocal: {files: {m4a, wav?}, bpm}, message}`. The Worker makes the items
  (ids, group id, folder = id) and copies the files to `items/<id>/<id>.musicxml` …. `failed {error}`: one line ≤ 500 chars.
- Backup (scope `backup`): `GET /api/mac/backup/tables` → `{tables: [{name, sql, rows}], indexes?: [sql]}`;
  `GET …/table/<name>?after=&limit=500` → `{rows: [{_rowid, …}], next: <last rowid>|null}` (rows in rowid order);
  `GET …/r2?cursor=` → `{objects: [{key, size, etag, uploaded}], cursor, truncated}`; `GET …/r2/<key>` → bytes;
  `GET …/meter` → `{month, resetAt, bytes, classA, classB, caps}` (the R2 meter).
  The backup checks the row count per table against `rows` and each object's md5 against a 32-hex `etag`.

## Migration (cutover) in short
`export_to_cloud.py export --data <copy> --out <dir>` (maps onto `cloud/migrations/*.sql`; `--mac-schema` keeps the
Mac's own tables) writes
`d1/data-NNN.sql` (one INSERT per row, foreign-key order, no BEGIN/COMMIT, statements > 100 KB listed in `report.json`
`oversize`), `d1/tables/*.json`, `d1/mac-schema.sql`, `r2-manifest.json`, `report.json`; it then loads everything into a
fresh SQLite with the cloud schema and checks rows + a digest per table (`verify.ok`). With M-CF's schema it also fills
`item_file`. Left out: `edit_session`, `page_scan`, `organize_scan` (local state) and tables the cloud schema lacks
(listed in `notes`). Queued / running jobs are exported as failed. `wrangler r2 object put` sets the content type
but no custom metadata (M-CF's own uploads also set `customMetadata.sha256`; `item_file.sha256` has it).
