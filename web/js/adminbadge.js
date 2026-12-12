// The cloud's admin badge: how many access requests and new devices wait on /admin (GET /api/admin/badge, admins only).
// Shown in the sidebar header and on the tab bar's More button; hidden when the call fails or answers 403 (not an
// admin, or not the cloud). Asks at most every 5 minutes, and again when the app comes back into view.
import { store } from './store.js';

const EVERY = 5 * 60_000;
let total = 0, last = 0, busy = false, started = false;

export function paintBadge() {
  const label = `${total} new on the admin page (access requests and new devices)`;
  const side = document.querySelector('#side .brand');
  let a = document.getElementById('admin-badge');
  if (side && !a) {
    a = Object.assign(document.createElement('a'), { id: 'admin-badge', className: 'admin-badge', href: '/admin', target: '_top' });
    side.after(a);
  }
  if (a) { a.hidden = !total; a.textContent = total ? `Admin ${total > 99 ? '99+' : total}` : ''; a.setAttribute('aria-label', label); }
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

export function startAdminBadge() {
  if (started) return paintBadge();
  started = true;
  ask(true);
  setInterval(() => ask(), 60_000);  // checks the clock; the call itself goes at most every 5 minutes
  addEventListener('focus', () => ask());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) ask(); });
}
