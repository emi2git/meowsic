// Admin (the cloud version, admins only): #/admin[/requests|users|devices|mail], inside the app like Stats or Tags.
// Reads GET /api/admin/*; changes are JSON POSTs to /api/admin/{requests,users,devices} (the Worker checks admin +
// same origin on every one: cloud/src/index.js). The server-rendered /admin pages send a browser here.
import { store } from '../store.js';
import { $, $$, esc, toast, sheet, confirmSheet } from '../ui.js';
import { refreshAdminBadge } from '../adminbadge.js';

export const ADMIN_TABS = [['', 'Usage'], ['requests', 'Requests'], ['users', 'Users'], ['devices', 'Devices'], ['mail', 'Mail']];

const fmtTime = (ms) => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '—');
// a time in two short lines (date, then time UTC), so the tables fit an iPad / iPhone
const when = (ms) => (ms ? `${new Date(ms).toISOString().slice(0, 10)}<br><span class="muted">${new Date(ms).toISOString().slice(11, 16)} UTC</span>` : '—');
const place = (r) => [r.city, r.country].filter(Boolean).join(', ') || '—';
const num = (x) => Number(x || 0).toLocaleString('en-US');
const GB = 1e9;
const gb = (b) => `${(b / GB).toFixed(2)} GB`;

async function get(path) {
  const r = await fetch('/api/admin/' + path, { cache: 'no-store' });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(typeof b.detail === 'string' ? b.detail : `Could not load (${r.status})`), { status: r.status, auth: b.auth });
  return b;
}
async function post(path, body) {
  const r = await fetch('/api/admin/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(typeof b.detail === 'string' ? b.detail : `Not done (${r.status})`);
  return b;
}

const table = (head, rows, empty = 'Nothing yet') => `<div class="adm-scroll"><table class="adm-table"><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
  <tbody>${rows.join('') || `<tr><td colspan="${head.length}" class="muted">${esc(empty)}</td></tr>`}</tbody></table></div>`;

const DEVICE_NOTE = `<p class="muted small">Revoke here ends <strong>one browser's sign-in</strong>: its device cookie and its Cloudflare Access session are refused (also if the cookie is deleted; the browser has to sign in with Google again), and the same browser from the same IP address is refused for 30 days. It does <strong>not</strong> lock the person out: signing in with Google again from another browser or network shows up here as a new device. <strong>Full lockout = revoke the <a href="#/admin/users">user</a> and remove their email from the Cloudflare Access policy.</strong></p>`;

// the buttons sit under the email (first column), so they are on screen on an iPhone without scrolling the table
function deviceRows(devices, focus = '') {
  return devices.map((d) => `<tr${d.id === focus ? ' class="hi"' : ''}><td class="email">${esc(d.email)}<div class="adm-acts">${d.revoked_at ? `<span class="muted">revoked</span> <button data-dev="${esc(d.id)}" data-email="${esc(d.email)}" data-action="allow">Allow again</button>`
      : `<button class="danger" data-dev="${esc(d.id)}" data-email="${esc(d.email)}" data-action="revoke">Revoke</button>`}</div></td>
    <td>${esc(d.kind)} · ${esc(d.browser)}<br><span class="muted small">${esc(String(d.ua || '').slice(0, 120))}</span></td>
    <td>${esc(place(d))}</td><td>${esc(d.ip)}</td><td class="nowrap">${when(d.first_seen)}</td><td class="nowrap">${when(d.last_seen)}</td><td>${num(d.requests)}</td></tr>`);
}
const DEVICE_HEAD = ['Who', 'Device', 'Where', 'IP', 'First seen', 'Last seen', 'Requests'];

const pct = (n, cap) => Math.min(100, Math.round((100 * n) / cap));
function meterRow(label, n, cap, fmt) {
  const p = pct(n, cap);
  return `<tr class="r2-${label.split(' ')[0].toLowerCase()}"><td>${esc(label)}</td><td>${esc(fmt(n))}</td><td>${esc(fmt(cap))}</td><td class="nowrap"><meter min="0" max="100" low="70" high="90" optimum="0" value="${p}"></meter> ${p}%${p >= 100 ? ' <strong>refused</strong>' : ''}</td></tr>`;
}
function meter(r) {
  if (!r?.caps) return '';
  const share = r.share ? ` Account split (shared with Emi Xiao Yang): Meowsic ${gb(r.share.account.bytes - r.share.xiaoYang.bytes)} / ${num(r.caps.classA)} / ${num(r.caps.classB)}, Xiao Yang ${gb(r.share.xiaoYang.bytes)} / ${num(r.share.xiaoYang.classA)} / ${num(r.share.xiaoYang.classB)}; free tier ${gb(r.share.free.bytes)} / ${num(r.share.free.classA)} / ${num(r.share.free.classB)}.` : '';
  return `<section class="card"><h2 id="r2-meter">File storage (R2): never pay</h2>
    ${table(['', 'Used', 'Cap', ''], [meterRow('Stored', r.bytes, r.caps.bytes, gb), meterRow('Class A ops (writes, lists) this month', r.classA, r.caps.classA, num), meterRow('Class B ops (reads) this month', r.classB, r.caps.classB, num)])}
    <p class="muted small" id="r2-note">Month ${esc(r.month)} (UTC); the op counts start again on ${esc(new Date(r.resetAt).toISOString().slice(0, 10))}.
    ${r.reconciledAt ? `Stored bytes checked against R2 ${esc(fmtTime(r.reconciledAt))} (${num(r.objects)} objects, off by ${num(r.drift || 0)} bytes).` : 'Stored bytes not yet checked against R2 (the daily cron does it).'}${esc(share)}</p></section>`;
}

// after an approve: the two steps the admin does by hand (Access policy, the invite)
function approvedSheet(r) {
  const s = sheet(`<h2>Approved: ${esc(r.email)}</h2>
    <p>One more step (Cloudflare does not let this app change its own sign-in rules):</p>
    <ol class="adm-steps"><li>Open <a href="${esc(r.dash)}" target="_blank" rel="noopener">Cloudflare Zero Trust → Access → Applications</a> → <b>Meowsic</b> → Policies → <b>Family</b> → Include → Emails, add <code>${esc(r.email)}</code>, Save.</li>
    <li>Send them this message yourself (email can only go to you):</li></ol>
    <pre class="adm-pre" id="adm-invite">${esc(r.invite)}</pre>
    <div class="modal-actions"><button data-copy>Copy message</button><button class="primary" data-close>Done</button></div>`);
  s.el.querySelector('[data-copy]').onclick = async () => { try { await navigator.clipboard.writeText(r.invite); toast('Copied'); } catch { toast('Select the text to copy it'); } };
}

const TABS = {
  async ''(box) {
    const u = await get('usage');
    const devName = new Map(u.devices.map((d) => [d.id, `${d.kind} · ${d.browser}`]));
    const c = u.counts || {};
    box.innerHTML = `<div class="tiles">
        <div class="tile"><small>Visits in 24 h</small><b>${num(c.visits_day)}</b></div>
        <div class="tile"><small>Visits in 7 days</small><b>${num(c.visits_week)}</b></div>
        <a class="tile" href="#/admin/requests"><small>Requests waiting</small><b>${num(c.pending)}</b></a>
        <a class="tile" href="#/admin/mail"><small>Mail not sent (kept here)</small><b>${num(c.unsent)}</b></a>
      </div>
      ${meter(u.r2)}
      <section class="card"><h2>Who</h2>${table(['Email', 'Status', 'Devices', 'First seen', 'Last seen', 'Requests'], u.users.map((r) => `<tr><td class="email">${esc(r.email)}${r.role === 'admin' ? ' <span class="pill">admin</span>' : ''}</td><td>${esc(r.status)}</td><td>${num(r.devices)}</td><td class="nowrap">${when(r.first_seen)}</td><td class="nowrap">${when(r.last_seen)}</td><td>${num(r.requests)}</td></tr>`))}</section>
      <section class="card"><h2>Devices</h2>${DEVICE_NOTE}${table(DEVICE_HEAD, deviceRows(u.devices))}</section>
      <section class="card"><h2>Recent visits</h2>${table(['When', 'Who', 'Where', 'IP', 'Device', 'Requests'], u.visits.map((v) => `<tr><td class="nowrap">${esc(fmtTime(v.started).slice(0, 10))}<br><span class="muted">${esc(fmtTime(v.started).slice(11, 16))} – ${esc(fmtTime(v.last).slice(11))}</span></td><td class="email">${esc(v.email)}</td><td>${esc(place(v))}</td><td>${esc(v.ip)}</td><td>${esc(devName.get(v.device_id) || String(v.device_id || '').slice(0, 8))}</td><td>${num(v.requests)}</td></tr>`))}
      <p class="muted small">Visits are kept 90 days.</p></section>`;
  },
  async requests(box) {
    const { requests } = await get('requests');
    box.innerHTML = `<section class="card"><h2>Access requests</h2>${table(['Email', 'When', 'Status', 'Note', 'From'], requests.map((r) => `<tr><td class="email">${esc(r.email)}${r.status === 'pending' ? `<div class="adm-acts"><button class="primary" data-req="${esc(r.id)}" data-action="approve">Approve</button> <button class="danger" data-req="${esc(r.id)}" data-action="reject">Reject</button></div>` : ''}</td>
      <td class="nowrap">${when(r.at)}</td><td>${esc(r.status)}</td><td>${esc(r.note)}</td><td>${esc([r.country, r.ip].filter(Boolean).join(' · '))}</td></tr>`), 'No requests yet')}</section>`;
  },
  async users(box) {
    const { users } = await get('users');
    box.innerHTML = `<section class="card"><h2>Users</h2><p class="muted small">Revoke stops a user at once (this list is checked on every request). Also remove them from the Cloudflare Access policy.</p>
      ${table(['Email', 'Role', 'Status', 'Approved'], users.map((r) => `<tr><td class="email">${esc(r.email)}${r.role === 'admin' ? '' : `<div class="adm-acts">${r.status === 'active' ? `<button class="danger" data-user="${esc(r.email)}" data-action="revoke">Revoke</button>` : `<button class="primary" data-user="${esc(r.email)}" data-action="activate">Let in</button>`}</div>`}</td>
        <td>${esc(r.role)}</td><td>${esc(r.status)}</td><td class="nowrap">${when(r.approved_at)}</td></tr>`))}</section>
      <section class="card"><h2>Add someone</h2><form id="adm-add" class="adm-add"><input name="email" type="email" required placeholder="their Gmail address" autocomplete="off"><button class="primary">Add as active user</button></form></section>`;
  },
  async devices(box, q) {
    const focus = q.get('device') || '';
    const { devices } = await get('devices' + (focus ? `?device=${encodeURIComponent(focus)}` : ''));
    refreshAdminBadge(); // the "new devices" count starts again from now
    box.innerHTML = `<section class="card"><h2>Devices</h2>${focus ? '<p>The device from the alert is highlighted.</p>' : ''}${DEVICE_NOTE}${table(DEVICE_HEAD, deviceRows(devices, focus))}</section>`;
    box.querySelector('tr.hi')?.scrollIntoView({ block: 'center' });
  },
  async mail(box) {
    const { mail, emailSetUp, origin } = await get('mail');
    const here = [location.origin, origin].filter(Boolean).map((o) => esc(o) + '/');
    // links to this site become clickable (Approve / Reject, revoke a device); everything else stays text
    const linked = (text) => esc(text).replace(/https?:\/\/[^\s<]+/g, (u) => (here.some((h) => u.startsWith(h)) ? `<a href="${u}">${u}</a>` : u));
    box.innerHTML = `<p class="muted small">Every alert and access request, also when no email can be sent (${emailSetUp ? 'email is set up' : 'no email domain set up: read them here'}). Kept 90 days.</p>
      ${mail.map((m) => `<section class="card adm-mail"><h2>${esc(m.subject)}</h2><p class="muted small">${esc(fmtTime(m.at))} · ${m.sent ? 'sent' : m.error ? `not sent: ${esc(m.error)}` : 'not sent (kept here)'}</p><pre class="adm-pre">${linked(m.body)}</pre></section>`).join('') || '<section class="card"><p class="muted">No mail yet.</p></section>'}`;
  },
};

export function adminView(main, ctx) {
  const tab = ADMIN_TABS.some(([k]) => k === (ctx.parts[1] || '')) ? ctx.parts[1] || '' : '';
  main.innerHTML = `<header class="top"><h1>Admin</h1></header>
    <div class="pad admin">
      <div class="seg adm-tabs" role="tablist" aria-label="Admin">${ADMIN_TABS.map(([k, l]) => `<button role="tab" data-tab="${k}" class="${k === tab ? 'on' : ''}" aria-selected="${k === tab}">${l}</button>`).join('')}</div>
      <div id="adm-body"><p class="muted">Loading…</p></div>
    </div>`;
  if (!store.cloud || !store.user?.admin) {
    $('#adm-body', main).innerHTML = `<section class="card"><h2>Admins only</h2><p class="muted small">This page is for the admin of the cloud version.</p></section>`;
    $('.adm-tabs', main).hidden = true;
    return;
  }
  let alive = true;
  const box = $('#adm-body', main);
  $$('.adm-tabs button', main).forEach((b) => { b.onclick = () => { location.hash = `#/admin${b.dataset.tab ? '/' + b.dataset.tab : ''}`; }; });
  const load = async () => {
    try { const holder = document.createElement('div'); await TABS[tab](holder, ctx.q); if (alive) box.replaceChildren(...holder.childNodes); }
    catch (e) {
      if (!alive) return;
      if (e.auth) store.loseAccess(e.message, e.auth);
      box.innerHTML = `<section class="card"><h2>Could not load</h2><p class="muted small">${esc(e.message)}</p><button id="adm-retry">Try again</button></section>`;
      $('#adm-retry', box).onclick = load;
    }
  };
  // every change: confirm the risky ones, POST, then show the list again
  const act = async (fn, after) => { try { const r = await fn(); after?.(r); refreshAdminBadge(); await load(); } catch (e) { toast(e.message); } };
  box.addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-action]');
    if (!b || b.disabled) return;
    const { action } = b.dataset;
    if (b.dataset.req) {
      if (action === 'reject' && !(await confirmSheet({ title: 'Reject this request?', body: 'Nothing is sent to them.', ok: 'Reject', danger: true }))) return;
      b.disabled = true;
      return act(() => post('requests', { id: b.dataset.req, action }), (r) => (r.invite ? approvedSheet(r) : toast(`Rejected: ${r.email}`)));
    }
    if (b.dataset.user) {
      if (action === 'revoke' && !(await confirmSheet({ title: `Revoke ${b.dataset.user}?`, body: 'They are stopped at once. Also remove them from the Cloudflare Access policy.', ok: 'Revoke', danger: true }))) return;
      b.disabled = true;
      return act(() => post('users', { email: b.dataset.user, action }), (r) => (r.invite ? approvedSheet(r) : toast(`Revoked: ${r.email}`)));
    }
    if (b.dataset.dev) {
      if (action === 'revoke' && !(await confirmSheet({ title: 'Revoke this device?', body: `Ends this browser's sign-in for ${b.dataset.email}.`, ok: 'Revoke', danger: true }))) return;
      b.disabled = true;
      return act(() => post('devices', { id: b.dataset.dev, email: b.dataset.email, action }), () => toast(action === 'revoke' ? 'Device revoked' : 'Device allowed again'));
    }
  });
  box.addEventListener('submit', (e) => {
    if (e.target.id !== 'adm-add') return;
    e.preventDefault();
    const email = e.target.email.value.trim();
    if (email) act(() => post('users', { email, action: 'add' }), (r) => approvedSheet(r));
  });
  load();
  return () => { alive = false; };
}
