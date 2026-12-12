-- Meowsic on Cloudflare: D1 schema, migration 0001.
-- Part 1 is server/schema.sql (the Mac's tables, same names and columns, so M-MAC's exporter copies rows 1:1).
-- Part 2 adds the Mac-only side tables (feedback, failure) and the cloud tables (users, devices, visits, requests,
-- job queue lease, files index, drafts, rate limits, email log). See cloud/README.md "Data mapping".
-- Files are in R2, never here: items/<item id>/<file name> (see README).


-- Edit notes open on an item (editsafe.py): a presence lock kept alive by the editor's heartbeat. While a row's
-- beat_at is recent, other API writes to that item are refused (423) unless they carry that session id.
CREATE TABLE IF NOT EXISTS edit_session (
  id         TEXT PRIMARY KEY,
  item_id    TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  beat_at    INTEGER NOT NULL,
  base_sha   TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS edit_session_item ON edit_session(item_id);

CREATE TABLE IF NOT EXISTS item (
  id          TEXT PRIMARY KEY,               -- 's-…' sheet, 'c-…' chords, 'm-…' score
  kind        TEXT NOT NULL CHECK (kind IN ('sheet','chords','score')),
  title       TEXT NOT NULL,
  artist      TEXT NOT NULL DEFAULT '',
  album       TEXT NOT NULL DEFAULT '',     -- the show / movie / collection: Frozen, Les Misérables, Carnival of the Animals ('' = not known)
  created_at  INTEGER NOT NULL,              -- ms since epoch
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER,                        -- set = in Trash
  -- per-item view state the UI remembers
  zoom        TEXT,                           -- sheet: 'two' | number; score: number
  rate        REAL,                           -- score playback tempo factor
  transpose   INTEGER,                        -- chords / score
  printed_at  INTEGER,                        -- last time it was printed (Printed / Never printed)
  legacy_ref  TEXT,                           -- where it came from in an old app (for migration re-runs)
  folder      TEXT,                           -- files live in items/<folder>/: '<id>' (older: '<id> <title>'), books 'Books/<title>'; NULL for chord charts
  origin_at   INTEGER                         -- original date: photo capture / file date / transcription / chord fetch (ms)
);

CREATE TABLE IF NOT EXISTS sheet (            -- kind = 'sheet'
  item_id   TEXT PRIMARY KEY REFERENCES item(id) ON DELETE CASCADE,
  source    TEXT NOT NULL CHECK (source IN ('photos','pdf')),
  pages     INTEGER NOT NULL,
  book      INTEGER NOT NULL DEFAULT 0,       -- 1 = a book (many songs); files in items/Books/<title>/
  version   TEXT NOT NULL DEFAULT '',         -- 'lead' | 'piano' | 'duet' | 'accomp'; '' = not known
  key       TEXT NOT NULL DEFAULT ''          -- 'C', 'Am', 'F#m', 'Eb major' (as written); '' = not known
);
CREATE TABLE IF NOT EXISTS sheet_page (
  item_id      TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  page         INTEGER NOT NULL,              -- 1-based
  file         TEXT NOT NULL,                 -- relative to items/<folder>/, e.g. 's-k3j9x2a 1.jpg'
  sha256       TEXT,                          -- blocks duplicate imports
  captured_at  INTEGER,
  ocr_text     TEXT,
  photo_id     TEXT,                          -- Apple Photos id when it came from Add music → From Photos (blocks importing it twice)
  PRIMARY KEY (item_id, page)
);

CREATE TABLE IF NOT EXISTS chord_chart (      -- kind = 'chords'
  item_id   TEXT PRIMARY KEY REFERENCES item(id) ON DELETE CASCADE,
  source    TEXT NOT NULL,                    -- 'ultimate-guitar' | 'hopamchuan' | 'pasted'
  url       TEXT NOT NULL DEFAULT '',
  key       TEXT NOT NULL DEFAULT '',
  capo      INTEGER NOT NULL DEFAULT 0,
  version   TEXT NOT NULL DEFAULT '',         -- 'lead' | 'piano' | 'duet' like a sheet; '' = not known
  text      TEXT NOT NULL                     -- ChordPro: "[C]Twinkle [F]little…", {c: Verse}
);

CREATE TABLE IF NOT EXISTS score (            -- kind = 'score'; each version is its own item
  item_id     TEXT PRIMARY KEY REFERENCES item(id) ON DELETE CASCADE,
  version     TEXT NOT NULL,                  -- original | vocal | lead | duet | accomp | clear | pro | easy (shown as Lead / Duet / Piano)
  musicxml    TEXT NOT NULL,                  -- file under items/<id>/ (edited notes are saved back here)
  musicxml_original TEXT,                     -- untouched copy, for "Revert note edits"
  midi        TEXT,
  pdf         TEXT,
  key         TEXT NOT NULL DEFAULT '',
  bpm         REAL,
  source      TEXT NOT NULL DEFAULT '',       -- 'YouTube' | 'Facebook' | 'Audio file · …' | 'From the score “…”' | 'Meowsic'
  group_id    TEXT,                           -- versions made from the same recording share this
  ai          INTEGER NOT NULL DEFAULT 0,     -- 1 = composed by Claude (source 'Meowsic'); added only by scripts/add-ai-score.py
  source_url  TEXT NOT NULL DEFAULT '',       -- the full original link (YouTube / Facebook); versions keep their parent's
  staves      INTEGER,                        -- staves in the MusicXML (1 = lead sheet, 2 = piano RH + LH); NULL = not read yet
  vocal_audio TEXT,                           -- "Make it sing (beta)": '<folder> vocal.m4a' (+ '<folder> vocal.wav') in items/<folder>/
  vocal_bpm   REAL                            -- the tempo it was sung at (the Voice player maps the playhead with it)
);

CREATE TABLE IF NOT EXISTS tag (
  name        TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS item_tag (
  item_id TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  tag     TEXT NOT NULL REFERENCES tag(name) ON DELETE CASCADE ON UPDATE CASCADE,
  PRIMARY KEY (item_id, tag)
);

CREATE TABLE IF NOT EXISTS annotation (       -- ink + text boxes, page-relative coordinates 0..1
  item_id  TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  page     TEXT NOT NULL,                     -- sheet page number, or 'score-<version>'
  strokes  TEXT NOT NULL,                     -- JSON array: {tool:'blue'|'red', pts:[[x,y]…]} | {tool:'text', pts:[[x,y]], text, color}
  PRIMARY KEY (item_id, page)
);

CREATE TABLE IF NOT EXISTS play_session (
  item_id    TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  opened_at  INTEGER NOT NULL,
  closed_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS play_item ON play_session(item_id, opened_at);

CREATE TABLE IF NOT EXISTS job (              -- transcriptions, "make another version", AI tag suggestions, photo → score, lyrics from a sheet, make it sing
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('transcribe','version','tags','omr','lyrics','sing','organize')),
  title       TEXT NOT NULL,
  source      TEXT NOT NULL DEFAULT '',
  outputs     TEXT NOT NULL,                  -- JSON array of versions
  status      TEXT NOT NULL CHECK (status IN ('queued','running','done','failed','cancelled')),
  stage       INTEGER NOT NULL DEFAULT 0,
  progress    REAL NOT NULL DEFAULT 0,
  log         TEXT NOT NULL DEFAULT '[]',     -- JSON array of {t, msg}
  result      TEXT,                           -- JSON: created item ids; tags jobs: {suggestions} or {groups}
  started_at  INTEGER NOT NULL,
  done_at     INTEGER,
  dismissed   INTEGER NOT NULL DEFAULT 0,
  params      TEXT NOT NULL DEFAULT '{}'      -- JSON: url, upload, fromItemId, artist, tags (what the runner needs)
);

CREATE TABLE IF NOT EXISTS activity (         -- the Activities page (jobs are listed from `job`)
  id         TEXT PRIMARY KEY,
  type       TEXT NOT NULL,                   -- add-sheet | add-chords | bin | restore | delete | print | make-tags | import | edit | rollback …
  title      TEXT NOT NULL,
  detail     TEXT NOT NULL DEFAULT '',
  at         INTEGER NOT NULL,
  undo       TEXT,                            -- JSON {steps: [{op, …}]} = how to roll it back (undo.py), or {none: why}; NULL = not recorded
  undone_at  INTEGER,                         -- rolled back at (the row is kept)
  undone_by  TEXT,                            -- the 'rollback' activity row that did it
  undo_of    TEXT,                            -- on a 'rollback' row: the activity (or job) id it rolled back
  final_at   INTEGER                          -- Final (24 h after `at`, set by the daily clean-up): no Undo, its old copies deleted
);

CREATE TABLE IF NOT EXISTS setting (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

-- ---------- Clean up state (was work/cleanup.json; init_db imports that file once and keeps it renamed) ----------
-- State tables follow their item (ON DELETE CASCADE). History tables (logs, undo records, suggestions) have no
-- foreign key and rows are never deleted: they only change state (undone_at, status). The old FILES kept for undo
-- are deleted by the daily clean-up 24 h later (dailycleanup.py).

CREATE TABLE IF NOT EXISTS page_scan (        -- cache of the trim / page-dot scan (rebuildable)
  item_id  TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  page     INTEGER NOT NULL,
  file     TEXT NOT NULL,                     -- the page file the scan looked at
  mtime    INTEGER NOT NULL,                  -- its modified time (s): a changed file is scanned again
  result   TEXT NOT NULL,                     -- JSON {trim, dots, box}
  v        INTEGER NOT NULL,                  -- scan version (cleanup.CACHE_V); another version = not scanned
  PRIMARY KEY (item_id, page)
);

CREATE TABLE IF NOT EXISTS cleanup_mark (     -- "fine as it is": key '<id>:<page>' (page), 'title:<id>', 'song:<id>'
  key      TEXT PRIMARY KEY,
  item_id  TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  kind     TEXT NOT NULL CHECK (kind IN ('page','title','song')),
  at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS cleanup_mark_item ON cleanup_mark(item_id);

CREATE TABLE IF NOT EXISTS sheet_decision (   -- "Go through sheets": keep / delete
  item_id   TEXT PRIMARY KEY REFERENCES item(id) ON DELETE CASCADE,
  decision  TEXT NOT NULL CHECK (decision IN ('keep','delete')),
  at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sheet_note (       -- notes for Claude (empty text = no note; the row stays)
  item_id  TEXT PRIMARY KEY REFERENCES item(id) ON DELETE CASCADE,
  text     TEXT NOT NULL,
  at       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS version_decision ( -- "Versions": keep / delete per item (versions.py); the log keeps every change
  item_id   TEXT PRIMARY KEY REFERENCES item(id) ON DELETE CASCADE,
  decision  TEXT NOT NULL CHECK (decision IN ('keep','delete')),
  at        INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS version_log (      -- history of every keep / delete / clear / trashed (append only)
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    TEXT NOT NULL,
  group_key  TEXT NOT NULL DEFAULT '',
  op         TEXT NOT NULL,                   -- keep | delete | clear | trashed
  at         INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS version_notsame (  -- "these are not the same song": the group's items then; undo sets undone_at
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  group_key  TEXT NOT NULL,
  item_ids   TEXT NOT NULL,                   -- JSON list; the group hides while its items are all in here
  at         INTEGER NOT NULL,
  undone_at  INTEGER
);

CREATE TABLE IF NOT EXISTS page_later (       -- pages left for later (the current marks)
  item_id  TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  page     INTEGER NOT NULL,
  at       INTEGER NOT NULL,
  PRIMARY KEY (item_id, page)
);
CREATE TABLE IF NOT EXISTS page_later_log (   -- history of every later / undo / cropped / kept (append only)
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id  TEXT NOT NULL,
  page     INTEGER NOT NULL,
  op       TEXT NOT NULL,                     -- later | undo | cropped | kept
  at       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS crop_frame (       -- saved crop frames 1 and 2 (box on the original photo)
  slot  TEXT PRIMARY KEY CHECK (slot IN ('1','2')),
  box   TEXT NOT NULL,                        -- JSON {top, bottom, left, right}
  at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS name_suggestion (  -- suggested names; replaced / accepted / dismissed rows stay
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id  TEXT NOT NULL,
  title    TEXT,                              -- NULL = no title suggested
  artist   TEXT,                              -- NULL = no artist suggested
  why      TEXT NOT NULL DEFAULT '',
  status   TEXT NOT NULL CHECK (status IN ('open','accepted','dismissed','replaced')),
  old      TEXT,                              -- JSON: the name an accept changed (for undo)
  new      TEXT,                              -- JSON: … and what it became
  at         INTEGER NOT NULL,
  done_at    INTEGER,
  undone_at  INTEGER                          -- an accept / dismiss taken back: this row stays, an open copy follows
);
CREATE INDEX IF NOT EXISTS name_suggestion_item ON name_suggestion(item_id, id);

CREATE TABLE IF NOT EXISTS book_split_mark (  -- Books → sheets: the pages where a new sheet starts
  book_id  TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE,
  page     INTEGER NOT NULL,
  title    TEXT NOT NULL DEFAULT '',
  at       INTEGER NOT NULL,
  PRIMARY KEY (book_id, page)
);
CREATE TABLE IF NOT EXISTS book_split_undo (  -- every make-sheets; unmake sets undone_at (rows stay)
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  book_id    TEXT NOT NULL,
  seq        INTEGER NOT NULL,                -- order within the book
  record     TEXT NOT NULL,                   -- JSON {at, lead, trashed, sheets, starts}
  at         INTEGER NOT NULL,
  undone_at  INTEGER
);
CREATE INDEX IF NOT EXISTS book_split_undo_book ON book_split_undo(book_id, seq);

CREATE TABLE IF NOT EXISTS photo_import (    -- every Add music → From Photos; undo sets undone_at (rows stay)
  id         TEXT PRIMARY KEY,
  album      TEXT NOT NULL,
  at         INTEGER NOT NULL,
  record     TEXT NOT NULL,                   -- JSON {id, album, session, at, sheets: [{id, title, pages, photos, cropped}]}
  undone_at  INTEGER
);

CREATE TABLE IF NOT EXISTS organize_reviewed (  -- Organize pages: "This is a complete song" — scans never bring it up again
  item_id  TEXT PRIMARY KEY REFERENCES item(id) ON DELETE CASCADE,
  at       INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS organize_scan (      -- Organize pages → Refresh: the newest scan's "Recommended to check" list
  id       INTEGER PRIMARY KEY CHECK (id = 1),
  job_id   TEXT,
  at       INTEGER NOT NULL,
  result   TEXT NOT NULL                        -- JSON {candidates: [{id, kind, score, reason, pages, others}], items}
);

-- ---------- tables the Mac makes in code (feedback.py, failures.py) ----------
CREATE TABLE IF NOT EXISTS feedback (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','in_progress','fixed','wontfix')),
  fixed_at INTEGER,
  fix_note TEXT NOT NULL DEFAULT '',
  device TEXT NOT NULL DEFAULT '',
  removed_at INTEGER,
  item_id TEXT NOT NULL DEFAULT '',
  item_kind TEXT NOT NULL DEFAULT '',
  item_title TEXT NOT NULL DEFAULT '',
  context TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS feedback_created ON feedback(created_at);
CREATE TABLE IF NOT EXISTS feedback_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  feedback_id TEXT NOT NULL REFERENCES feedback(id),
  change TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL,
  fix_note TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS feedback_history_fb ON feedback_history(feedback_id);
CREATE TABLE IF NOT EXISTS failure (
  id        TEXT PRIMARY KEY,
  at        INTEGER NOT NULL,
  source    TEXT NOT NULL,
  name      TEXT NOT NULL DEFAULT '',
  refs      TEXT NOT NULL DEFAULT '{}',
  job_id    TEXT NOT NULL DEFAULT '',
  stage     TEXT NOT NULL DEFAULT '',
  error     TEXT NOT NULL DEFAULT '',
  trace     TEXT NOT NULL DEFAULT '',
  retry     TEXT NOT NULL DEFAULT '',
  retried_at INTEGER,
  retry_job TEXT NOT NULL DEFAULT '',
  origin    TEXT NOT NULL DEFAULT 'live'
);
CREATE INDEX IF NOT EXISTS failure_at ON failure(at);
CREATE UNIQUE INDEX IF NOT EXISTS failure_job ON failure(job_id) WHERE job_id <> '';

-- ---------- more tables the Mac makes in code (completeinfo.py, photoimport.py): kept so the export is lossless ----------
CREATE TABLE IF NOT EXISTS info_mark (  -- Complete info: 'skip' (to the end) | 'unknown' (hidden until Reset)
  item_id TEXT PRIMARY KEY, how TEXT NOT NULL CHECK (how IN ('skip','unknown')), at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS photo_handled (  -- photos added or skipped: never offered again
  photo_id TEXT PRIMARY KEY, sha256 TEXT, album TEXT, state TEXT NOT NULL, at INTEGER NOT NULL,
  item_id TEXT, import_id TEXT, filename TEXT, date INTEGER);
CREATE INDEX IF NOT EXISTS photo_handled_sha ON photo_handled(sha256);
CREATE TABLE IF NOT EXISTS photo_check (album TEXT PRIMARY KEY, at INTEGER NOT NULL);

-- ---------- cloud only ----------
-- Job queue for the Mac helper (/api/mac/*): the lease the helper holds while it works on a job.
ALTER TABLE job ADD COLUMN lease_id TEXT;
ALTER TABLE job ADD COLUMN lease_until INTEGER;
ALTER TABLE job ADD COLUMN claimed_at INTEGER;
ALTER TABLE job ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS job_queue ON job(status, started_at);
CREATE TABLE IF NOT EXISTS job_input (        -- what a claimed job may download (GET /api/mac/files/<key>)
  job_id  TEXT NOT NULL,
  name    TEXT NOT NULL,
  key     TEXT NOT NULL,                      -- R2 key
  size    INTEGER NOT NULL DEFAULT 0,
  sha256  TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (job_id, name)
);
CREATE INDEX IF NOT EXISTS job_input_key ON job_input(key);
CREATE TABLE IF NOT EXISTS job_output (       -- results the helper uploaded (PUT /api/mac/jobs/<id>/files/<name>)
  job_id  TEXT NOT NULL,
  name    TEXT NOT NULL,
  key     TEXT NOT NULL,
  size    INTEGER NOT NULL,
  type    TEXT NOT NULL,
  at      INTEGER NOT NULL,
  PRIMARY KEY (job_id, name)
);

-- Index of every item file in R2 (items/<item id>/<name>): size, type, hash. The rows that name files
-- (sheet_page.file, score.musicxml …) are unchanged; this table is for listing, quotas and backups.
CREATE TABLE IF NOT EXISTS item_file (
  item_id    TEXT NOT NULL,
  name       TEXT NOT NULL,
  key        TEXT NOT NULL UNIQUE,
  size       INTEGER NOT NULL,
  type       TEXT NOT NULL DEFAULT '',
  sha256     TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (item_id, name)
);

-- Edit notes drafts (was <data>/drafts/<item>/draft-<session>.json; the edited MusicXML is in R2 drafts/<item>/<session>.musicxml)
CREATE TABLE IF NOT EXISTS edit_draft (
  item_id   TEXT NOT NULL,
  session   TEXT NOT NULL,
  sha       TEXT NOT NULL DEFAULT '',
  ops       TEXT NOT NULL,
  n         INTEGER NOT NULL DEFAULT 0,
  saved_at  INTEGER NOT NULL,
  title     TEXT NOT NULL DEFAULT '',
  has_xml   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (item_id, session)
);

-- Who may sign in (second lock after Cloudflare Access). status: active | pending | revoked.
CREATE TABLE IF NOT EXISTS users (
  email        TEXT PRIMARY KEY,                -- lower case, the Access JWT's email
  role         TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin','user')),
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('active','pending','revoked')),
  created_at   INTEGER NOT NULL,
  approved_at  INTEGER,
  approved_by  TEXT,
  revoked_at   INTEGER,
  note         TEXT NOT NULL DEFAULT ''
);
-- No seed row here (the repo is public): the owner's admin row is added once at setup with their own email
-- (cloud/SETUP.md: wrangler d1 execute … INSERT INTO users … 'admin', 'active').

-- Devices: a random id in an HttpOnly cookie (mz_device) per browser, per signed-in user.
CREATE TABLE IF NOT EXISTS devices (
  id          TEXT NOT NULL,                   -- the cookie value (random, 32 hex)
  email       TEXT NOT NULL,
  first_seen  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL,
  requests    INTEGER NOT NULL DEFAULT 0,
  kind        TEXT NOT NULL DEFAULT '',         -- iPhone | iPad | Mac | Windows | Android | Linux | other
  browser     TEXT NOT NULL DEFAULT '',         -- Safari | Chrome | Firefox | Edge | Home Screen app …
  ua          TEXT NOT NULL DEFAULT '',
  ip          TEXT NOT NULL DEFAULT '',         -- last IP
  country     TEXT NOT NULL DEFAULT '',
  city        TEXT NOT NULL DEFAULT '',
  revoked_at  INTEGER,
  revoked_by  TEXT,
  alerted_at  INTEGER,                          -- new-device email sent
  PRIMARY KEY (id, email)
);
CREATE INDEX IF NOT EXISTS devices_email ON devices(email, last_seen);

-- Visit log (one row per device per 30 min of use; kept 90 days, cron prune)
CREATE TABLE IF NOT EXISTS visits (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  email     TEXT NOT NULL,
  device_id TEXT NOT NULL,
  started   INTEGER NOT NULL,
  last      INTEGER NOT NULL,
  requests  INTEGER NOT NULL DEFAULT 1,
  ip        TEXT NOT NULL DEFAULT '',
  country   TEXT NOT NULL DEFAULT '',
  city      TEXT NOT NULL DEFAULT '',
  path      TEXT NOT NULL DEFAULT ''            -- first path of the visit (no query string)
);
CREATE INDEX IF NOT EXISTS visits_device ON visits(device_id, last);
CREATE INDEX IF NOT EXISTS visits_started ON visits(started);

-- Request access (the only page open without Access)
CREATE TABLE IF NOT EXISTS access_requests (
  id          TEXT PRIMARY KEY,
  email       TEXT NOT NULL,
  note        TEXT NOT NULL DEFAULT '',
  at          INTEGER NOT NULL,
  ip          TEXT NOT NULL DEFAULT '',
  country     TEXT NOT NULL DEFAULT '',
  ua          TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','expired')),
  nonce       TEXT NOT NULL,                    -- in the signed link; cleared when used (single use)
  decided_at  INTEGER,
  decided_by  TEXT
);
CREATE INDEX IF NOT EXISTS access_requests_email ON access_requests(email, at);

-- Fixed-window rate limits (key = what + who + window start)
CREATE TABLE IF NOT EXISTS rate (
  key    TEXT PRIMARY KEY,
  n      INTEGER NOT NULL,
  until  INTEGER NOT NULL
);

-- Every email the Worker sends (admin only). Dev: body kept so tests can read it; production: no body.
CREATE TABLE IF NOT EXISTS email_log (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  at      INTEGER NOT NULL,
  kind    TEXT NOT NULL,                         -- request | new-device
  subject TEXT NOT NULL,
  body    TEXT NOT NULL DEFAULT '',
  sent    INTEGER NOT NULL DEFAULT 0,            -- 1 = handed to send_email
  error   TEXT NOT NULL DEFAULT ''
);

-- Small cloud state: 'gen' = library generation (bumped on every write; the cached list in R2 cache/ is rebuilt when it differs)
CREATE TABLE IF NOT EXISTS cloud_meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);
INSERT OR IGNORE INTO cloud_meta(key, value) VALUES ('gen', '1');
