// Devices, visit log and the new-device alert.
// A device = a random id in the HttpOnly Secure SameSite=Lax cookie `mz_device`, per browser, bound to the Access
// sign-in session it was seen with (auth.js sessionOf). Rows are made only on a top-level page load (navigation): an
// API call without a known device cookie is served but writes nothing. A page load without a known cookie reuses the
// user's device row with the same browser (user agent) + IP made in the last 24 h (a browser that drops cookies does not
// make a row per load), else makes a new row and alerts the admin (rate limited). Every D1 write here counts against
// the user's daily write cap (quota.js WRITE_CAPS), like an API write.
// Revoke (admin): refused from then on are (1) that cookie, (2) that Access session with or without a cookie (dropping
// the cookie does not get around it; the HTML error also clears the site's cookies, Access's included, so the browser
// must sign in with Google again), (3) the same user agent from the same IP for that user, 30 days. Someone who signs
// in with Google again from another browser or network comes back as a new device (alert). Full lockout = revoke the
// user and remove them from the Access policy (admin.js DEVICE_NOTE says so).
import { HttpError, randomId, where } from './http.js';
import { sendAdminMail } from './email.js';
import { add, hit } from './rate.js';
import { fmtTime } from './html.js';
import { WRITE_CAPS } from './quota.js';

export const COOKIE = 'mz_device';
const VISIT_GAP_MS = 30 * 60 * 1000;
const DAY = 86400_000;
export const UA_IP_BLOCK_MS = 30 * DAY;

/** Count n D1 writes against the user's daily write cap; false when the day's cap is used up. */
export const countWrites = (env, email, n) => add(env, `w:${email}:n`, n, WRITE_CAPS.writes, DAY);

export function parseUA(ua = '') {
  let kind = 'other';
  if (/iPhone|iPod/.test(ua)) kind = 'iPhone';
  else if (/iPad/.test(ua)) kind = 'iPad';
  else if (/Android/.test(ua)) kind = /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
  else if (/Macintosh|Mac OS X/.test(ua)) kind = 'Mac';
  else if (/Windows/.test(ua)) kind = 'Windows';
  else if (/CrOS/.test(ua)) kind = 'Chromebook';
  else if (/Linux/.test(ua)) kind = 'Linux';
  let browser = 'other';
  if (/Edg(A|iOS)?\//.test(ua)) browser = 'Edge';
  else if (/CriOS\//.test(ua)) browser = 'Chrome';
  else if (/FxiOS\/|Firefox\//.test(ua)) browser = 'Firefox';
  else if (/HeadlessChrome\//.test(ua)) browser = 'Chrome (headless)';
  else if (/Chrome\//.test(ua)) browser = 'Chrome';
  else if (/Version\/.*Safari\//.test(ua)) browser = 'Safari';
  else if (/(iPhone|iPad).*AppleWebKit/.test(ua) && !/Safari\//.test(ua)) browser = 'Home Screen app';
  return { kind, browser };
}

export function readDeviceCookie(request) {
  const c = request.headers.get('cookie') || '';
  const m = c.match(/(?:^|;\s*)mz_device=([0-9a-f]{32})(?:;|$)/);
  return m ? m[1] : '';
}

export const deviceCookie = (id) => `${COOKIE}=${id}; Path=/; Max-Age=34560000; HttpOnly; Secure; SameSite=Lax`;

const revoked = () => new HttpError(403, 'This device was signed out by the admin. Ask the admin to let it in again.', { auth: 'device-revoked' });

/**
 * Track one signed-in request. Returns {id, setCookie?} (id '' = not tracked). Throws 403 when the device, its Access
 * session or (without a known cookie) its user agent + IP was revoked. opts.navigation: a top-level page load.
 * Writes that need not hold the reply go through ctx.waitUntil.
 */
// D1 writes per device are capped (F2: the free plan has 100 k writes a day): last seen / visit log at most once an
// hour per device, and never for API GETs (the app polls).
const WRITE_EVERY_MS = 3600_000;
export async function track(request, env, ctx, user, { quiet = false, navigation = false } = {}) {
  const cookieId = readDeviceCookie(request);
  const t = Date.now();
  const w = where(request);
  const ua = (request.headers.get('user-agent') || '').slice(0, 300);
  const { kind, browser } = parseUA(ua);
  const path = new URL(request.url).pathname.slice(0, 120);
  const session = user.session || '';
  // one read: this cookie's row, and whether this session / this UA + IP was revoked for this user
  const [own, block] = await env.DB.batch([
    env.DB.prepare('SELECT revoked_at, last_seen, session FROM devices WHERE id=? AND email=?').bind(cookieId, user.email),
    env.DB.prepare(`SELECT MAX(session<>'' AND session=?2) AS by_session, MAX(ua=?3 AND ip=?4 AND revoked_at>?5) AS by_place
      FROM devices WHERE email=?1 AND revoked_at IS NOT NULL`).bind(user.email, session, ua, w.ip, t - UA_IP_BLOCK_MS),
  ]);
  const row = cookieId ? own.results[0] : null;
  const b = block.results[0] || {};
  if (row?.revoked_at || b.by_session) throw revoked();
  const visit = (id) => async () => {
    const up = await env.DB.prepare('UPDATE visits SET last=?1, requests=requests+1 WHERE id=(SELECT id FROM visits WHERE device_id=?2 AND email=?3 AND last>?4 ORDER BY id DESC LIMIT 1)')
      .bind(t, id, user.email, t - VISIT_GAP_MS).run();
    if (!up.meta.changes) {
      await env.DB.prepare('INSERT INTO visits(email, device_id, started, last, requests, ip, country, city, path) VALUES (?,?,?,?,1,?,?,?,?)')
        .bind(user.email, id, t, t, w.ip, w.country, w.city, path).run();
    }
  };
  if (row) {
    // a known device: last seen at most once an hour; a new Access session (a fresh Google sign-in) is noted at once
    const newSession = session && row.session !== session;
    if (newSession || (!quiet && !(row.last_seen > t - WRITE_EVERY_MS))) {
      if (await countWrites(env, user.email, 2)) {
        ctx.waitUntil(Promise.all([
          env.DB.prepare('UPDATE devices SET last_seen=?, requests=requests+1, ip=?, country=?, city=?, ua=?, kind=?, browser=?, session=? WHERE id=? AND email=?')
            .bind(t, w.ip, w.country, w.city, ua, kind, browser, session, cookieId, user.email).run(),
          visit(cookieId)(),
        ]).catch(() => {}));
      }
    }
    return { id: cookieId, setCookie: null };
  }
  // no known cookie: a revoked browser (same UA + IP) stays out for 30 days
  if (b.by_place) throw revoked();
  // only a top-level page load makes or reuses a device row (and sets the cookie); API calls write nothing
  if (!navigation) return { id: '', setCookie: null };
  const same = await env.DB.prepare('SELECT id FROM devices WHERE email=? AND ua=? AND ip=? AND revoked_at IS NULL AND first_seen>? ORDER BY first_seen DESC LIMIT 1')
    .bind(user.email, ua, w.ip, t - DAY).first();
  if (same) {
    if (await countWrites(env, user.email, 2)) {
      ctx.waitUntil(Promise.all([
        env.DB.prepare('UPDATE devices SET last_seen=?, requests=requests+1, session=? WHERE id=? AND email=?').bind(t, session, same.id, user.email).run(),
        visit(same.id)(),
      ]).catch(() => {}));
    }
    return { id: same.id, setCookie: deviceCookie(same.id) };
  }
  if (!(await countWrites(env, user.email, 2))) return { id: '', setCookie: null }; // the day's writes are used up: serve, don't track
  const id = randomId(16);
  const ins = await env.DB.prepare(`INSERT INTO devices(id, email, first_seen, last_seen, requests, kind, browser, ua, ip, country, city, session)
    VALUES (?,?,?,?,1,?,?,?,?,?,?,?) ON CONFLICT(id, email) DO NOTHING`).bind(id, user.email, t, t, kind, browser, ua, w.ip, w.country, w.city, session).run();
  await visit(id)();
  if (ins.meta.changes) await alertNewDevice(request, env, user, { id, kind, browser, ua, ...w, t });
  return { id, setCookie: deviceCookie(id) };
}

async function alertNewDevice(request, env, user, d) {
  // at most 5 alerts per user per hour and 20 in all per hour (a browser that drops cookies can't flood the inbox)
  if (!(await hit(env, `alert:user:${user.email}`, 5, 3600_000)) || !(await hit(env, 'alert:all', 20, 3600_000))) {
    // F4: say that alerts were held back (one note per user per hour, kept in /admin/mail, not mailed)
    if (await hit(env, `alert:held:${user.email}`, 1, 3600_000)) {
      await env.DB.prepare("INSERT INTO email_log(at, kind, subject, body) VALUES (?, 'new-device-held', ?, ?)").bind(Date.now(),
        `Meowsic: more new devices for ${user.email}: alerts held back for this hour`,
        `More new devices than the alert limit (5 per user, 20 in all per hour) signed in for ${user.email}. Their alerts were not sent. See /admin/devices. Full lockout = revoke the user and remove them from the Access policy.`).run();
    }
    return;
  }
  const origin = new URL(request.url).origin;
  const place = [d.city, d.country].filter(Boolean).join(', ') || 'unknown place';
  const subject = `Meowsic: new device for ${user.email} (${d.kind}, ${place})`;
  const text = [
    'A signed-in user opened Meowsic on a device not seen before.', '',
    `Who:     ${user.email}`,
    `Where:   ${place} — IP ${d.ip || 'unknown'}`,
    `Device:  ${d.kind} · ${d.browser}`,
    `Browser: ${d.ua || 'unknown'}`,
    `When:    ${fmtTime(d.t)}`, '',
    'If this was not them, revoke the device: it ends that browser\'s sign-in (also without its cookie) and refuses the',
    'same browser from the same IP for 30 days (sign-in with Google needed, then press Revoke):',
    `${origin}/admin/devices?device=${d.id}`, '',
    'To lock the person out completely: Users → Revoke, and remove the email from the Cloudflare Access policy.',
  ].join('\n');
  await sendAdminMail(env, 'new-device', subject, text);
  await env.DB.prepare('UPDATE devices SET alerted_at=? WHERE id=? AND email=?').bind(Date.now(), d.id, user.email).run();
}
