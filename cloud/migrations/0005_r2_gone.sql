-- R2 meter: one row per deleted object version (meter.js delete). Two requests that delete the same object at the
-- same time (e.g. two purges) both saw its size; only the one whose row goes in subtracts it, so stored bytes are
-- never subtracted twice. Rows older than a day are pruned by the daily cron (the reconcile has fixed any drift by then).
CREATE TABLE IF NOT EXISTS r2_gone (
  key TEXT NOT NULL,
  version TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (key, version)
);
CREATE INDEX IF NOT EXISTS r2_gone_at ON r2_gone(at);
