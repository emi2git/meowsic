-- R2 usage meter (Cloudflare must never charge: R2 is the only usage-billed part of the account).
-- Every R2 call of the Worker goes through src/meter.js, which reserves its operation here BEFORE it runs and refuses
-- it past the caps (meter.js CAPS). The Mac exporter adds its own uploads (mac/export_to_cloud.py). The daily cron
-- sets r2_stored from a full R2 list (reconcile).

CREATE TABLE IF NOT EXISTS r2_usage (          -- operations per calendar month (UTC)
  month TEXT PRIMARY KEY,                        -- 'YYYY-MM'
  class_a INTEGER NOT NULL DEFAULT 0,            -- put, delete, list, multipart (create / part / complete / abort)
  class_b INTEGER NOT NULL DEFAULT 0,            -- get, head
  updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS r2_stored (         -- one row: bytes stored now
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bytes INTEGER NOT NULL DEFAULT 0,
  objects INTEGER NOT NULL DEFAULT 0,            -- from the last reconcile (+ exporter uploads)
  reconciled_at INTEGER,
  drift INTEGER                                  -- counted minus listed at the last reconcile
);
INSERT OR IGNORE INTO r2_stored(id, bytes, objects) VALUES (1, 0, 0);
