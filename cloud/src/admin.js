// Admin pages (role admin only; index.js checks): usage dashboard, requests, users, devices.
// All changes are POST forms with a same-origin check. Every value is escaped (html.js esc).
import { HttpError, json, readJson, readText, sameOrigin } from './http.js';
import { esc, page, adminNav, fmtTime } from './html.js';
import { decide, approvedPage, approvedInfo } from './access.js';
import { usage as r2Usage, GB } from './meter.js';

const place = (r) => [r.city, r.country].filter(Boolean).join(', ') || '—';

export async function usage(env) {
  const day = Date.now() - 86400_000, week = Date.now() - 7 * 86400_000;
  const [users, devices, visits, counts] = await env.DB.batch([
    env.DB.prepare(`SELECT u.email, u.role, u.status, u.approved_at, COUNT(d.id) AS devices, MAX(d.last_seen) AS last_seen, MIN(d.first_seen) AS first_seen,
      COALESCE(SUM(d.requests),0) AS requests FROM users u LEFT JOIN devices d ON d.email=u.email GROUP BY u.email ORDER BY last_seen DESC NULLS LAST, u.email`),
    env.DB.prepare('SELECT id, email, kind, browser, ua, ip, country, city, first_seen, last_seen, requests, revoked_at FROM devices ORDER BY last_seen DESC LIMIT 200'),
    env.DB.prepare('SELECT email, device_id, started, last, requests, ip, country, city, path FROM visits ORDER BY last DESC LIMIT 100'),
    env.DB.prepare('SELECT (SELECT COUNT(*) FROM visits WHERE last>?1) AS visits_day, (SELECT COUNT(*) FROM visits WHERE last>?2) AS visits_week, (SELECT COUNT(*) FROM access_requests WHERE status=\'pending\') AS pending, (SELECT COUNT(*) FROM email_log WHERE sent=0 AND at>?2) AS unsent').bind(day, week),
  ]);
  return { users: users.results, devices: devices.results, visits: visits.results, counts: counts.results[0], r2: await r2Usage(env) };
}

// The R2 meter (meter.js): Cloudflare must never charge, so the Worker refuses past these caps.
const pct = (n, cap) => Math.min(100, Math.round((100 * n) / cap));
function meterRow(label, n, cap, fmt) {
  const p = pct(n, cap);
  return `<tr class="r2-${label.split(' ')[0].toLowerCase()}"><td>${esc(label)}</td><td>${esc(fmt(n))}</td><td>${esc(fmt(cap))}</td><td><meter min="0" max="100" low="70" high="90" optimum="0" value="${p}"></meter> ${p}%${p >= 100 ? ' <strong>refused</strong>' : ''}</td></tr>`;
}
export function meterHtml(r) {
  const gb = (b) => `${(b / GB).toFixed(2)} GB`, n = (x) => Number(x).toLocaleString('en-US');
  return `<h2 id="r2-meter">File storage (R2): never pay</h2><table><tr><th></th><th>Used</th><th>Cap</th><th></th></tr>
${meterRow('Stored', r.bytes, r.caps.bytes, gb)}
${meterRow('Class A ops (writes, lists) this month', r.classA, r.caps.classA, n)}
${meterRow('Class B ops (reads) this month', r.classB, r.caps.classB, n)}</table>
<p class="muted">Month ${esc(r.month)} (UTC); the op counts start again on ${esc(new Date(r.resetAt).toISOString().slice(0, 10))}.
${r.reconciledAt ? `Stored bytes checked against R2 ${esc(fmtTime(r.reconciledAt))} (${n(r.objects)} objects, off by ${n(r.drift || 0)} bytes).` : 'Stored bytes not yet checked against R2 (the daily cron does it).'}
Account split (shared with Emi Xiao Yang): Meowsic ${gb(r.share.account.bytes - r.share.xiaoYang.bytes)} / ${n(r.caps.classA)} / ${n(r.caps.classB)}, Xiao Yang ${gb(r.share.xiaoYang.bytes)} / ${n(r.share.xiaoYang.classA)} / ${n(r.share.xiaoYang.classB)};
free tier ${gb(r.share.free.bytes)} / ${n(r.share.free.classA)} / ${n(r.share.free.classB)}.</p>`;
}

export async function usageJson(env) { return json(await usage(env)); }

export async function dashboard(env) {
  const u = await usage(env);
  const devName = new Map(u.devices.map((d) => [d.id, `${d.kind} · ${d.browser}`]));
  return page('Usage · Meowsic admin', `${adminNav()}<h1>Usage</h1>
<p><a href="/admin/mail">Mail</a> (${u.counts.unsent} not sent, kept here) · ${u.counts.visits_day} visits in 24 h · ${u.counts.visits_week} in 7 days · ${u.counts.pending ? `<a href="/admin/requests">${u.counts.pending} access request(s) waiting</a>` : 'no requests waiting'}</p>
${meterHtml(u.r2)}
<h2>Who</h2><table><tr><th>Email</th><th>Status</th><th>Devices</th><th>First seen</th><th>Last seen</th><th>Requests</th></tr>
${u.users.map((r) => `<tr><td>${esc(r.email)}${r.role === 'admin' ? ' <span class="muted">admin</span>' : ''}</td><td>${esc(r.status)}</td><td>${r.devices}</td><td>${esc(fmtTime(r.first_seen))}</td><td>${esc(fmtTime(r.last_seen))}</td><td>${r.requests}</td></tr>`).join('')}</table>
<h2>Devices</h2>${DEVICE_NOTE}${deviceTable(u.devices)}
<h2>Recent visits</h2><table><tr><th>When</th><th>Who</th><th>Where</th><th>IP</th><th>Device</th><th>Requests</th></tr>
${u.visits.map((v) => `<tr><td>${esc(fmtTime(v.started))} – ${esc(fmtTime(v.last).slice(11))}</td><td>${esc(v.email)}</td><td>${esc(place(v))}</td><td>${esc(v.ip)}</td><td>${esc(devName.get(v.device_id) || v.device_id.slice(0, 8))}</td><td>${v.requests}</td></tr>`).join('')}</table>
<p class="muted">Visits are kept 90 days.</p>`);
}

// What a device revoke does (devices.js): it ends that browser's Access sign-in (with or without its cookie) and keeps
// the same browser + IP out for 30 days. It is not a lockout of the person: they can sign in with Google again from
// another browser / network (a new-device alert). Full lockout = revoke the user + remove them from the Access policy.
export const DEVICE_NOTE = '<p class="muted note-device">Revoke here ends <strong>one browser\'s sign-in</strong>: its device cookie and its Cloudflare Access session are refused (also if the cookie is deleted; the browser has to sign in with Google again), and the same browser from the same IP address is refused for 30 days. It does <strong>not</strong> lock the person out: signing in with Google again from another browser or network shows up here as a new device. <strong>Full lockout = revoke the <a href="/admin/users">user</a> and remove their email from the Cloudflare Access policy.</strong></p>';

/** GET /api/admin/badge (admins): what waits on /admin, for the app's header badge. Reads only (one D1 query). */
export async function badge(env) {
  const r = await env.DB.prepare(`SELECT (SELECT COUNT(*) FROM access_requests WHERE status='pending') AS requests,
    (SELECT COUNT(*) FROM devices WHERE first_seen > COALESCE((SELECT CAST(value AS INTEGER) FROM cloud_meta WHERE key='admin_seen_devices'), 0)) AS new_devices`).first();
  const requests = Number(r?.requests || 0), newDevices = Number(r?.new_devices || 0);
  return json({ requests, newDevices, total: requests + newDevices, url: '/admin' });
}
/** The admin looked at the devices: the badge's "new devices" start again from now (one write per page view). */
async function markDevicesSeen(env) {
  await env.DB.prepare("INSERT INTO cloud_meta(key, value) VALUES ('admin_seen_devices', ?1) ON CONFLICT(key) DO UPDATE SET value=?1").bind(String(Date.now())).run();
}

function deviceTable(devices, focus = '') {
  return `<table><tr><th>Who</th><th>Device</th><th>Where</th><th>IP</th><th>First seen</th><th>Last seen</th><th>Requests</th><th></th></tr>
${devices.map((d) => `<tr${d.id === focus ? ' class="hi"' : ''}><td>${esc(d.email)}</td><td>${esc(d.kind)} · ${esc(d.browser)}<br><span class="muted">${esc(d.ua.slice(0, 120))}</span></td>
<td>${esc(place(d))}</td><td>${esc(d.ip)}</td><td>${esc(fmtTime(d.first_seen))}</td><td>${esc(fmtTime(d.last_seen))}</td><td>${d.requests}</td>
<td><form method="post" action="/admin/devices" class="inline"><input type="hidden" name="id" value="${esc(d.id)}"><input type="hidden" name="email" value="${esc(d.email)}">
${d.revoked_at ? `<span class="muted">revoked</span> <button name="action" value="allow">Allow again</button>` : `<button class="danger" name="action" value="revoke">Revoke</button>`}</form></td></tr>`).join('')}</table>`;
}

export async function devicesPage(request, env) {
  const focus = new URL(request.url).searchParams.get('device') || '';
  const rows = (await env.DB.prepare('SELECT * FROM devices ORDER BY (id=?) DESC, last_seen DESC LIMIT 300').bind(focus).all()).results;
  await markDevicesSeen(env);
  return page('Devices · Meowsic admin', `${adminNav()}<h1>Devices</h1>${focus ? '<p>The device from the alert is highlighted.</p>' : ''}${DEVICE_NOTE}${deviceTable(rows, focus)}`);
}

export async function requestsPage(env) {
  const rows = (await env.DB.prepare('SELECT * FROM access_requests ORDER BY at DESC LIMIT 200').all()).results;
  return page('Requests · Meowsic admin', `${adminNav()}<h1>Access requests</h1><table><tr><th>When</th><th>Email</th><th>Note</th><th>From</th><th>Status</th><th></th></tr>
${rows.map((r) => `<tr><td>${esc(fmtTime(r.at))}</td><td>${esc(r.email)}</td><td>${esc(r.note)}</td><td>${esc([r.country, r.ip].filter(Boolean).join(' · '))}</td><td>${esc(r.status)}</td>
<td>${r.status === 'pending' ? `<form method="post" action="/admin/requests" class="inline"><input type="hidden" name="id" value="${esc(r.id)}"><button class="ok" name="action" value="approve">Approve</button> <button class="danger" name="action" value="reject">Reject</button></form>` : ''}</td></tr>`).join('')}</table>`);
}

export async function usersPage(env) {
  const rows = (await env.DB.prepare('SELECT * FROM users ORDER BY role, email').all()).results;
  return page('Users · Meowsic admin', `${adminNav()}<h1>Users</h1><p class="muted">Revoke stops a user at once (this list is checked on every request). Also remove them from the Cloudflare Access policy.</p>
<table><tr><th>Email</th><th>Role</th><th>Status</th><th>Approved</th><th></th></tr>
${rows.map((r) => `<tr><td>${esc(r.email)}</td><td>${esc(r.role)}</td><td>${esc(r.status)}</td><td>${esc(fmtTime(r.approved_at))}</td>
<td>${r.role === 'admin' ? '' : `<form method="post" action="/admin/users" class="inline"><input type="hidden" name="email" value="${esc(r.email)}">${r.status === 'active' ? '<button class="danger" name="action" value="revoke">Revoke</button>' : '<button class="ok" name="action" value="activate">Let in</button>'}</form>`}</td></tr>`).join('')}</table>
<h2>Add someone</h2><form method="post" action="/admin/users"><input type="hidden" name="action" value="add"><p><input name="email" type="email" required placeholder="their Gmail address"></p><button>Add as active user</button></form>`);
}

async function form(request) {
  if (!sameOrigin(request)) throw new HttpError(403, 'Cross-site request refused');
  return Object.fromEntries(new URLSearchParams(await readText(request, 4096)));
}

export async function postRequests(request, env, admin) {
  const f = await form(request);
  const email = await decide(env, admin, String(f.id || ''), f.action);
  if (f.action === 'approve') return approvedPage(env, email, env.PUBLIC_ORIGIN || new URL(request.url).origin);
  return Response.redirect(new URL('/admin/requests', request.url).toString(), 303);
}

const owner = (env) => String(env.OWNER_EMAIL || '').toLowerCase(); // a secret; preflight refuses everything while it is unset

// The admin actions, shared by the server-rendered forms (/admin/*, same-origin form POSTs) and the app's admin screen
// (/api/admin/*, JSON writes behind index.js checkWrite). Both need an admin (index.js needAdmin) first.
export async function userAction(env, admin, rawEmail, action) {
  const email = String(rawEmail || '').trim().toLowerCase();
  if (!email.includes('@') || email.length > 254) throw new HttpError(400, 'Bad email');
  const t = Date.now();
  if (action === 'add' || action === 'activate') {
    await env.DB.prepare(`INSERT INTO users(email, role, status, created_at, approved_at, approved_by) VALUES (?, 'user', 'active', ?, ?, ?)
      ON CONFLICT(email) DO UPDATE SET status='active', approved_at=excluded.approved_at, approved_by=excluded.approved_by, revoked_at=NULL`).bind(email, t, t, admin.email).run();
    return { email, approved: true };
  }
  if (action === 'revoke') {
    if (email === owner(env)) throw new HttpError(403, 'The owner cannot be revoked');
    await env.DB.prepare("UPDATE users SET status='revoked', revoked_at=? WHERE email=? AND role<>'admin'").bind(t, email).run();
    return { email, approved: false };
  }
  throw new HttpError(400, 'Unknown action');
}

export async function deviceAction(env, admin, id, email, action) {
  const revoke = action === 'revoke';
  if (!revoke && action !== 'allow') throw new HttpError(400, 'Unknown action');
  // only the owner may revoke the owner's devices (another admin could otherwise lock the owner out)
  if (revoke && String(email || '') === owner(env) && admin.email !== owner(env)) throw new HttpError(403, "Only the owner can revoke the owner's devices");
  await env.DB.prepare('UPDATE devices SET revoked_at=?, revoked_by=? WHERE id=? AND email=?')
    .bind(revoke ? Date.now() : null, revoke ? admin.email : null, String(id || ''), String(email || '')).run();
}

export async function postUsers(request, env, admin) {
  const f = await form(request);
  const r = await userAction(env, admin, f.email, f.action);
  if (r.approved) return approvedPage(env, r.email, env.PUBLIC_ORIGIN || new URL(request.url).origin);
  return Response.redirect(new URL('/admin/users', request.url).toString(), 303);
}

export async function postDevices(request, env, admin) {
  const f = await form(request);
  await deviceAction(env, admin, f.id, f.email, f.action);
  return Response.redirect(new URL('/admin/devices', request.url).toString(), 303);
}

/** Every mail the Worker made (alerts, access requests), newest first: the inbox when no email domain is set up. */
export async function mailPage(request, env) {
  const origin = env.PUBLIC_ORIGIN || new URL(request.url).origin;
  const rows = (await env.DB.prepare('SELECT * FROM email_log ORDER BY id DESC LIMIT 100').all()).results;
  // links to this site become clickable (Approve / Reject, revoke a device); everything else stays text
  const linked = (text) => esc(text).replace(/https?:\/\/[^\s<]+/g, (u) => (u.startsWith(esc(origin) + '/') ? `<a href="${u}">${u}</a>` : u));
  return page('Mail · Meowsic admin', `${adminNav()}<h1>Mail</h1><p class="muted">Every alert and access request, also when no email can be sent
(${env.EMAIL ? 'email is set up' : 'no email domain set up: read them here'}). Kept 90 days.</p>
${rows.map((m) => `<div class="card"><strong>${esc(m.subject)}</strong><br><span class="muted">${esc(fmtTime(m.at))} · ${m.sent ? 'sent' : m.error ? `not sent: ${esc(m.error)}` : 'not sent (kept here)'}</span>
<pre>${linked(m.body)}</pre></div>`).join('') || '<p>No mail yet.</p>'}`);
}

// ---------- JSON for the app's admin screen (web/js/views/admin.js, #/admin) ----------
// Reads: GET /api/admin/{requests,users,devices,mail}. Writes: POST /api/admin/{requests,users,devices} with JSON;
// index.js runs checkWrite (Origin = this site + JSON) and needAdmin before any of these. Never saved by the
// service worker (sw.js NEVER_SAVED).
const DEVICE_COLS = 'id, email, kind, browser, ua, ip, country, city, first_seen, last_seen, requests, revoked_at';

export async function requestsJson(env) {
  const rows = (await env.DB.prepare('SELECT id, email, note, country, ip, status, at, decided_at, decided_by FROM access_requests ORDER BY at DESC LIMIT 200').all()).results;
  return json({ requests: rows });
}
export async function usersJson(env) {
  const rows = (await env.DB.prepare('SELECT email, role, status, approved_at, revoked_at FROM users ORDER BY role, email').all()).results;
  return json({ users: rows });
}
export async function devicesJson(request, env) {
  const focus = new URL(request.url).searchParams.get('device') || '';
  const rows = (await env.DB.prepare(`SELECT ${DEVICE_COLS} FROM devices ORDER BY (id=?) DESC, last_seen DESC LIMIT 300`).bind(focus).all()).results;
  await markDevicesSeen(env);
  return json({ devices: rows, focus });
}
export async function mailJson(request, env) {
  const rows = (await env.DB.prepare('SELECT id, at, kind, subject, body, sent, error FROM email_log ORDER BY id DESC LIMIT 100').all()).results;
  return json({ mail: rows, emailSetUp: !!env.EMAIL, origin: env.PUBLIC_ORIGIN || new URL(request.url).origin });
}

const bodyOf = (request) => readJson(request, 4096);
export async function apiRequests(request, env, admin) {
  const b = await bodyOf(request);
  const email = await decide(env, admin, String(b.id || ''), b.action);
  return json({ email, action: b.action, ...(b.action === 'approve' ? approvedInfo(env, email, env.PUBLIC_ORIGIN || new URL(request.url).origin) : {}) });
}
export async function apiUsers(request, env, admin) {
  const b = await bodyOf(request);
  const r = await userAction(env, admin, b.email, b.action);
  return json({ ...r, ...(r.approved ? approvedInfo(env, r.email, env.PUBLIC_ORIGIN || new URL(request.url).origin) : {}) });
}
export async function apiDevices(request, env, admin) {
  const b = await bodyOf(request);
  await deviceAction(env, admin, b.id, b.email, b.action);
  return json({ ok: true });
}
