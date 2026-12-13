// Request access (the only page with an Access Bypass policy) and the admin's Approve / Reject.
//
// /request-access/           GET: the form (Turnstile widget). No sign-in. A STATIC page (web/request-access/, no
//                            Worker run); the Worker's requestPage below is the page shown again after a form POST.
// /api/request-access        GET: the Turnstile site key (for the static page when the deploy has no key.json).
// /api/request-access        POST {email, note?, cf-turnstile-response}: Turnstile checked server-side, 5 per IP per
//                            hour and 30 in all per day, 4 KB body cap, and the SAME reply whether or not the email
//                            is known. A new request emails the admin a signed, single-use, 7-day link.
// /admin/decide?t=…          GET (admin, signed in): shows the request with Approve / Reject buttons. Changes nothing
//                            (mail scanners that pre-fetch the link do nothing).
// /admin/decide              POST t, action (admin + same-origin): uses the token once; Approve = users row active.
//                            The page then shows the one manual step: add the email to the Access policy, and a
//                            ready-to-copy invite for the person (send_email can only mail the admin).
import { HttpError, LIMITS, json, readText, randomId, sameOrigin, uid, where } from './http.js';
import { isDev } from './auth.js';
import { hit } from './rate.js';
import { sendAdminMail } from './email.js';
import { esc, page, adminNav, fmtTime } from './html.js';

const TOKEN_DAYS = 7;
const UNIFORM = 'Thank you. If this address can be invited, the admin will get in touch.';
const EMAIL_RE = /^[^\s@<>()"',;:\\]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;
// Cloudflare's documented Turnstile test secrets: decided here without a network call, and only in dev
const TEST_SECRETS = { '1x0000000000000000000000000000000AA': true, '2x0000000000000000000000000000000AA': false, '3x0000000000000000000000000000000AA': false };

export const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';

// ---------- signed tokens ----------
const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); };

async function hmacKey(env) {
  if (!env.APPROVAL_SECRET || env.APPROVAL_SECRET.length < 32) throw new HttpError(500, 'APPROVAL_SECRET is not set (32+ characters)');
  return crypto.subtle.importKey('raw', new TextEncoder().encode(env.APPROVAL_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function signToken(env, payload) {
  const body = b64u(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(env), new TextEncoder().encode(body)));
  return `${body}.${b64u(sig)}`;
}

export async function readToken(env, token) {
  const [body, sig] = String(token || '').split('.');
  if (!body || !sig || token.length > 1000) throw new HttpError(400, 'This link is not valid.');
  let ok = false;
  try { ok = await crypto.subtle.verify('HMAC', await hmacKey(env), unb64u(sig), new TextEncoder().encode(body)); } catch { ok = false; }
  if (!ok) throw new HttpError(400, 'This link is not valid.');
  const p = JSON.parse(new TextDecoder().decode(unb64u(body)));
  if (typeof p.e !== 'number' || p.e < Date.now()) throw new HttpError(410, 'This link has expired (links last 7 days). Use Admin → Requests instead.');
  return p;
}

// A requester's note goes into the admin's mail: no working links in it (hxxp://, example[.]com)
export function defang(text) {
  return text.replace(/:\/\//g, '[:]//').replace(/([a-z0-9-])\.(?=[a-z0-9-])/gi, '$1[.]').replace(/@/g, ' at ');
}

// ---------- Turnstile ----------
async function turnstileOk(env, token, ip, request) {
  if (!token || typeof token !== 'string' || token.length > 2048) return false;
  const secret = env.TURNSTILE_SECRET || '';
  if (secret in TEST_SECRETS) return isDev(env) ? TEST_SECRETS[secret] : false; // test secrets never pass in production
  if (!secret) return false;
  try {
    const r = await fetch(`${TURNSTILE_ORIGIN}/turnstile/v0/siteverify`, { method: 'POST', body: new URLSearchParams({ secret, response: token, remoteip: ip }) });
    const j = await r.json();
    // the token must be for this site's host (a token solved on another site with the same key is refused)
    const host = env.PUBLIC_ORIGIN ? new URL(env.PUBLIC_ORIGIN).hostname : new URL(request.url).hostname;
    return j.success === true && j.hostname === host;
  } catch { return false; }
}

// ---------- pages ----------
export function requestPage(env, { message = '', status = 200 } = {}) {
  const site = esc(env.TURNSTILE_SITE_KEY || '');
  return page('Request access · Meowsic', `<h1>Meowsic</h1>
<div class="card"><p>Meowsic is a private family app. Ask the admin for access with your Google (Gmail) address.</p>
${message ? `<p><strong>${esc(message)}</strong></p>` : ''}
<form method="post" action="/api/request-access">
<p><label>Your Gmail address<br><input name="email" type="email" required maxlength="254" autocomplete="email"></label></p>
<p><label>A note for the admin (optional)<br><textarea name="note" maxlength="500" rows="3"></textarea></label></p>
<div class="cf-turnstile" data-sitekey="${site}"></div>
<p><button type="submit">Request access</button></p></form></div>`,
  { status, head: `<script src="${TURNSTILE_ORIGIN}/turnstile/v0/api.js" async defer></script>` });
}

async function parseRequestBody(request) {
  const type = request.headers.get('content-type') || '';
  const text = await readText(request, LIMITS.requestAccess);
  if (type.includes('application/json')) { try { return { form: false, data: JSON.parse(text || '{}') }; } catch { throw new HttpError(400, 'Bad JSON'); } }
  return { form: true, data: Object.fromEntries(new URLSearchParams(text)) };
}

export async function postRequestAccess(request, env) {
  const w = where(request);
  const { form, data } = await parseRequestBody(request);
  const reply = (status, message) => (form ? requestPage(env, { message, status }) : json({ ok: status === 200, message }, status));
  // Turnstile first (F2): no D1 write (not even a rate counter) for a request that did not pass it
  if (!(await turnstileOk(env, data['cf-turnstile-response'] || data.turnstile, w.ip, request))) return reply(400, 'The check that you are a person did not pass. Please try again.');
  const email = String(data.email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email) || email.length > 254) return reply(400, 'Please enter a valid email address.');
  const t = Date.now();
  // an email that is already in (active user) or already waiting (pending request): a no-op, before any counter, so
  // repeats (a person pressing again, or a flood of known addresses) write nothing and never use up the daily cap
  const user = await env.DB.prepare('SELECT status FROM users WHERE email=?').bind(email).first();
  const open = await env.DB.prepare("SELECT id FROM access_requests WHERE email=? AND status='pending' AND at>?").bind(email, t - TOKEN_DAYS * 86400_000).first();
  if (user?.status === 'active' || open) return reply(200, UNIFORM);
  if (!(await hit(env, `ra:ip:${w.ip}`, 5, 3600_000))) return reply(429, 'Too many requests. Please try again later.');
  // the overall daily cap (the D1 write guard) counts only new requests that passed Turnstile; see SETUP "Known risk"
  if (!(await hit(env, 'ra:all', 30, 86400_000))) return reply(429, 'Too many requests. Please try again later.');
  const note = defang(String(data.note || '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').slice(0, 500));
  {
    const id = uid('req'), nonce = randomId(12);
    await env.DB.prepare('INSERT INTO access_requests(id, email, note, at, ip, country, ua, nonce) VALUES (?,?,?,?,?,?,?,?)')
      .bind(id, email, note, t, w.ip, w.country, (request.headers.get('user-agent') || '').slice(0, 300), nonce).run();
    const token = await signToken(env, { r: id, n: nonce, e: t + TOKEN_DAYS * 86400_000 });
    const origin = env.PUBLIC_ORIGIN || new URL(request.url).origin;
    const link = `${origin}/admin/decide?t=${encodeURIComponent(token)}`;
    await sendAdminMail(env, 'request', `Meowsic: access request from ${email}`, [
      `${email} asks for access to Meowsic.`,
      note ? `Their note: ${note}` : 'No note.',
      `From: ${[w.city, w.country].filter(Boolean).join(', ') || 'unknown place'} (IP ${w.ip || 'unknown'}), ${fmtTime(t)}`, '',
      `Approve: ${link}&action=approve`,
      `Reject:  ${link}&action=reject`, '',
      'Both links open a page (Google sign-in) where you press the button; opening the link alone changes nothing.',
      `The link works once and expires in ${TOKEN_DAYS} days.`,
    ].join('\n'));
  }
  return reply(200, UNIFORM);
}

// ---------- decide (admin) ----------
async function requestRow(env, id) {
  return env.DB.prepare('SELECT * FROM access_requests WHERE id=?').bind(id).first();
}

export async function getDecide(request, env) {
  const url = new URL(request.url);
  const t = url.searchParams.get('t') || '';
  const p = await readToken(env, t);
  const r = await requestRow(env, p.r);
  if (!r || r.nonce !== p.n || r.status !== 'pending') return page('Already decided', `${adminNav()}<h1>This request was already decided</h1><p>The link works once. See <a href="/admin/requests">Requests</a>.</p>`, { status: 409 });
  const pre = url.searchParams.get('action');
  return page('Access request', `${adminNav()}<h1>Access request</h1><div class="card">
<p><strong>${esc(r.email)}</strong></p><p class="muted">${esc(r.note) || 'No note.'}</p>
<p class="muted">${esc([r.country, r.ip].filter(Boolean).join(' · '))} · ${esc(fmtTime(r.at))}</p>
<form method="post" action="/admin/decide" class="inline"><input type="hidden" name="t" value="${esc(t)}"><input type="hidden" name="action" value="approve"><button class="ok"${pre === 'approve' ? ' autofocus' : ''}>Approve</button></form>
<form method="post" action="/admin/decide" class="inline"><input type="hidden" name="t" value="${esc(t)}"><input type="hidden" name="action" value="reject"><button class="danger"${pre === 'reject' ? ' autofocus' : ''}>Reject</button></form>
</div>`);
}

export async function decide(env, admin, id, action, nonce = null) {
  if (!['approve', 'reject'].includes(action)) throw new HttpError(400, 'action must be approve or reject');
  const t = Date.now();
  // single use: the nonce is cleared in the same statement that decides
  const sql = nonce === null
    ? "UPDATE access_requests SET status=?, decided_at=?, decided_by=?, nonce='' WHERE id=? AND status='pending' RETURNING email"
    : "UPDATE access_requests SET status=?, decided_at=?, decided_by=?, nonce='' WHERE id=? AND status='pending' AND nonce=? AND nonce<>'' RETURNING email";
  const st = env.DB.prepare(sql);
  const row = await (nonce === null ? st.bind(action === 'approve' ? 'approved' : 'rejected', t, admin.email, id) : st.bind(action === 'approve' ? 'approved' : 'rejected', t, admin.email, id, nonce)).first();
  if (!row) throw new HttpError(409, 'This request was already decided (links work once).');
  if (action === 'approve') {
    await env.DB.prepare(`INSERT INTO users(email, role, status, created_at, approved_at, approved_by) VALUES (?, 'user', 'active', ?, ?, ?)
      ON CONFLICT(email) DO UPDATE SET status='active', approved_at=excluded.approved_at, approved_by=excluded.approved_by, revoked_at=NULL`)
      .bind(row.email, t, t, admin.email).run();
  }
  return row.email;
}

/** After an approve: where to add the email in Cloudflare Access, and the invite to send by hand. */
export function approvedInfo(env, email, origin) {
  const dash = env.CF_ACCOUNT_ID ? `https://one.dash.cloudflare.com/${encodeURIComponent(env.CF_ACCOUNT_ID)}/access/apps` : 'https://one.dash.cloudflare.com/';
  return { dash, invite: `Hi! You now have access to Meowsic: ${origin}/ — sign in with Google using ${email}.` };
}

export function approvedPage(env, email, origin) {
  const { dash, invite } = approvedInfo(env, email, origin);
  return page('Approved', `${adminNav()}<h1>Approved: ${esc(email)}</h1><div class="card">
<p>One more step (Cloudflare does not let this app change its own sign-in rules):</p>
<ol><li>Open <a href="${esc(dash)}" target="_blank" rel="noopener">Cloudflare Zero Trust → Access → Applications</a> → <b>Meowsic</b> → Policies → <b>Family</b> → Include → Emails, add <code>${esc(email)}</code>, Save.</li>
<li>Send them this message yourself (email can only go to you):</li></ol>
<pre>${esc(invite)}</pre></div>`);
}

export async function postDecide(request, env, admin) {
  if (!sameOrigin(request)) throw new HttpError(403, 'Cross-site request refused');
  const form = Object.fromEntries(new URLSearchParams(await readText(request, 4096)));
  const p = await readToken(env, form.t);
  const email = await decide(env, admin, p.r, form.action, p.n);
  const origin = env.PUBLIC_ORIGIN || new URL(request.url).origin;
  if (form.action === 'approve') return approvedPage(env, email, origin);
  return page('Rejected', `${adminNav()}<h1>Rejected: ${esc(email)}</h1><p>Nothing was sent to them.</p>`);
}
