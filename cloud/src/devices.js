// Devices, visit log and the new-device alert.
// A device = a random id in the HttpOnly Secure SameSite=Lax cookie `mz_device`, per browser. Signed-in requests
// update that device's row (last seen, IP, city, request count) and the visit log (kept 90 days) at most once an hour,
// API GETs never (D1 write budget). A device never seen before for that user emails the admin once (rate
// limited) with a link to revoke it; a revoked device gets 403 on every request.
import { HttpError, randomId, where } from './http.js';
import { sendAdminMail } from './email.js';
import { hit } from './rate.js';
import { fmtTime } from './html.js';

export const COOKIE = 'mz_device';
const VISIT_GAP_MS = 30 * 60 * 1000;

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

/**
 * Track one signed-in request. Returns {id, setCookie?}. Throws 403 when the device was revoked.
 * Writes that need not hold the reply go through ctx.waitUntil.
 */
// D1 writes per device are capped (F2: the free plan has 100 k writes a day): last seen / visit log at most once an
// hour per device, and never for API GETs (the app polls).
const WRITE_EVERY_MS = 3600_000;
export async function track(request, env, ctx, user, { quiet = false } = {}) {
  let id = readDeviceCookie(request);
  let setCookie = null;
  if (!id) { id = randomId(16); setCookie = deviceCookie(id); }
  const t = Date.now();
  const w = where(request);
  const ua = (request.headers.get('user-agent') || '').slice(0, 300);
  const { kind, browser } = parseUA(ua);
  const path = new URL(request.url).pathname.slice(0, 120);
  const row = await env.DB.prepare('SELECT revoked_at, first_seen, last_seen FROM devices WHERE id=? AND email=?').bind(id, user.email).first();
  if (row?.revoked_at) throw new HttpError(403, 'This device was signed out by the admin. Ask the admin to let it in again.', { auth: 'device-revoked' });
  const visit = async () => {
    const up = await env.DB.prepare('UPDATE visits SET last=?1, requests=requests+1 WHERE id=(SELECT id FROM visits WHERE device_id=?2 AND email=?3 AND last>?4 ORDER BY id DESC LIMIT 1)')
      .bind(t, id, user.email, t - VISIT_GAP_MS).run();
    if (!up.meta.changes) {
      await env.DB.prepare('INSERT INTO visits(email, device_id, started, last, requests, ip, country, city, path) VALUES (?,?,?,?,1,?,?,?,?)')
        .bind(user.email, id, t, t, w.ip, w.country, w.city, path).run();
    }
  };
  if (!row) {
    const ins = await env.DB.prepare(`INSERT INTO devices(id, email, first_seen, last_seen, requests, kind, browser, ua, ip, country, city)
      VALUES (?,?,?,?,1,?,?,?,?,?,?) ON CONFLICT(id, email) DO NOTHING`).bind(id, user.email, t, t, kind, browser, ua, w.ip, w.country, w.city).run();
    await visit();
    if (ins.meta.changes) await alertNewDevice(request, env, user, { id, kind, browser, ua, ...w, t });
  } else if (!quiet && !(row.last_seen > t - WRITE_EVERY_MS)) {
    ctx.waitUntil(Promise.all([
      env.DB.prepare('UPDATE devices SET last_seen=?, requests=requests+1, ip=?, country=?, city=?, ua=?, kind=?, browser=? WHERE id=? AND email=?')
        .bind(t, w.ip, w.country, w.city, ua, kind, browser, id, user.email).run(),
      visit(),
    ]).catch(() => {}));
  }
  return { id, setCookie };
}

async function alertNewDevice(request, env, user, d) {
  // at most 5 alerts per user per hour and 20 in all per hour (a browser that drops cookies can't flood the inbox)
  if (!(await hit(env, `alert:user:${user.email}`, 5, 3600_000)) || !(await hit(env, 'alert:all', 20, 3600_000))) {
    // F4: say that alerts were held back (one note per user per hour, kept in /admin/mail, not mailed)
    if (await hit(env, `alert:held:${user.email}`, 1, 3600_000)) {
      await env.DB.prepare("INSERT INTO email_log(at, kind, subject, body) VALUES (?, 'new-device-held', ?, ?)").bind(Date.now(),
        `Meowsic: more new devices for ${user.email}: alerts held back for this hour`,
        `More new devices than the alert limit (5 per user, 20 in all per hour) signed in for ${user.email}. Their alerts were not sent. See /admin/devices; to lock someone out revoke the user.`).run();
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
    'If this was not them, revoke the device (sign-in with Google needed, then press Revoke):',
    `${origin}/admin/devices?device=${d.id}`, '',
    'To lock the person out completely: Users → Revoke, and remove the email from the Cloudflare Access policy.',
  ].join('\n');
  await sendAdminMail(env, 'new-device', subject, text);
  await env.DB.prepare('UPDATE devices SET alerted_at=? WHERE id=? AND email=?').bind(Date.now(), d.id, user.email).run();
}
