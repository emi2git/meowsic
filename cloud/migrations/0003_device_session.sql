-- Device revoke that means something (devices.js): each device row keeps the Access sign-in session it was last seen
-- with (auth.js sessionOf: a hash of the Access token's subject + issue time, not the token). A revoked device's session
-- is refused even without its cookie, and so is the same browser (user agent) from the same IP for 30 days.
ALTER TABLE devices ADD COLUMN session TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS devices_session ON devices(email, session);
