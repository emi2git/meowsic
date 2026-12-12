// D1 holds at most 500 MB on the free plan, and every user shares it (F6). JSON writes land in D1, so:
// - per user per day: at most USER_D1_PER_DAY bytes of JSON bodies (on top of the general WRITE_CAPS);
// - the whole database: JSON writes are refused (507) once it is over DB_MAX (room is kept for the app's own rows);
// - per record: ink per page / per item, one setting / all settings, draft ops (checked where they are stored).
import { HttpError, KB, MB } from './http.js';
import { add } from './rate.js';

// Per user per day: API writes + the device / visit rows devices.js makes (one counter), and uploaded bytes.
export const WRITE_CAPS = { writes: 3000, bytes: 1500 * 1024 * 1024 };

export const QUOTA = { inkPage: 512 * KB, inkItem: 4 * MB, inkPages: 500, setting: 16 * KB, settingsTotal: 1 * MB, settingKeys: 500,
  draftOps: 1 * MB, userD1PerDay: 20 * MB, dbMax: 450 * MB };

/** A JSON write by `email` of `len` bytes: refused (429 / 507) when the user's day or the database is full. */
export async function d1Write(env, email, len) {
  const day = 86400_000;
  if (!(await add(env, `w:${email}:d1`, len, QUOTA.userD1PerDay, day))) throw new HttpError(429, 'Too much saved today. Please try again tomorrow.');
  const r = await env.DB.prepare('SELECT 1').run();
  const size = Number(r?.meta?.size_after || 0);
  if (size > QUOTA.dbMax) throw new HttpError(507, 'The library database is full. Ask the admin.');
}

export const tooBig = (what, max) => new HttpError(413, `${what} is too large (over ${Math.round(max / KB)} KB)`);
