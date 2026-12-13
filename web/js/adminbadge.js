// The cloud's admin count: how many access requests and new devices wait (GET /api/admin/badge, admins only).
// Shown on the Admin entry of the side menu (#side-admin) and on the tab bar's More button; hidden when the call fails
// or answers 403 (not an admin, or not the cloud). Asks at most every 5 minutes, again when the app comes back into
// view, and at once after a change on the Admin screen (refreshAdminBadge).
import { store } from './store.js';

const EVERY = 5 * 60_000;
let total = 0, last = 0, busy = false, started = false;

/** What the side menu's Admin entry shows ('' = nothing waits). */
export const adminCount = () => (total ? (total > 99 ? '99+' : String(total)) : '');

export function paintBadge() {
  const label = `${total} new on the admin page (access requests and new devices)`;
  const a = document.getElementById('side-admin');
  if (a) {
    let i = a.querySelector('i');
    if (total && !i) { i = Object.assign(document.createElement('i'), { className: 'live' }); a.append(i); }
    if (i) { i.hidden = !total; i.textContent = adminCount(); }
    if (total) a.setAttribute('aria-label', `Admin: ${label}`); else a.removeAttribute('aria-label');
  }
  const more = document.getElementById('tab-more');
  if (more) more.dataset.adminBadge = total ? String(Math.min(total, 99)) : '';
}

async function ask(force = false) {
  if (!store.cloud || !store.user?.admin || busy || document.hidden) return; // a normal user never asks (no 403 each load)
  if (!force && Date.now() - last < EVERY) return;
  busy = true; last = Date.now();
  try {
    const r = await fetch('/api/admin/badge', { cache: 'no-store' });
    const j = r.ok ? await r.json().catch(() => null) : null;
    total = Number(j?.total ?? 0) || 0;
  } catch { total = 0; } finally { busy = false; }
  paintBadge();
}

export const refreshAdminBadge = () => ask(true);

export function startAdminBadge() {
  if (started) return paintBadge();
  started = true;
  ask(true);
  setInterval(() => ask(), 60_000);  // checks the clock; the call itself goes at most every 5 minutes
  addEventListener('focus', () => ask());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) ask(); });
}
