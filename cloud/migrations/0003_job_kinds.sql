-- More Mac job kinds (cloudflare-features): the features that need the Mac now go through the job queue instead of
-- 501. SQLite cannot change a CHECK, so the job table is made again with the same columns, in the same order:
--   simplepiano  Simple piano with "main note only" (music21) -> a new 'clear' version
--   midi         a score's MIDI file made again from its MusicXML (music21)
--   chords       Find chords online: a search or one chart, fetched by the Mac (allowed sites only)
--   photos       Add sheet music from the Photos album: the Mac uploads the new photos as pages
-- ('lyrics', 'tags' were already allowed; the cloud now queues them too.)
CREATE TABLE job_kinds_new (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('transcribe','version','tags','omr','lyrics','sing','organize','simplepiano','midi','chords','photos')),
  title       TEXT NOT NULL,
  source      TEXT NOT NULL DEFAULT '',
  outputs     TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('queued','running','done','failed','cancelled')),
  stage       INTEGER NOT NULL DEFAULT 0,
  progress    REAL NOT NULL DEFAULT 0,
  log         TEXT NOT NULL DEFAULT '[]',
  result      TEXT,
  started_at  INTEGER NOT NULL,
  done_at     INTEGER,
  dismissed   INTEGER NOT NULL DEFAULT 0,
  params      TEXT NOT NULL DEFAULT '{}',
  lease_id    TEXT,
  lease_until INTEGER,
  claimed_at  INTEGER,
  attempts    INTEGER NOT NULL DEFAULT 0
);
INSERT INTO job_kinds_new (id, kind, title, source, outputs, status, stage, progress, log, result, started_at, done_at, dismissed, params, lease_id, lease_until, claimed_at, attempts)
  SELECT id, kind, title, source, outputs, status, stage, progress, log, result, started_at, done_at, dismissed, params, lease_id, lease_until, claimed_at, attempts FROM job;
DROP TABLE job;
ALTER TABLE job_kinds_new RENAME TO job;
CREATE INDEX IF NOT EXISTS job_queue ON job(status, started_at);
