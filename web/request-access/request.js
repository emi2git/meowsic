// Request access (static page): the Turnstile widget with this site's key. The key comes from key.json next to this
// file, a static file made at deploy (cloud/SETUP.md step 7, git-ignored); without it (dev) from GET
// /api/request-access (the Worker's TURNSTILE_SITE_KEY: one Worker run per page view).
// The form is sent with fetch (JSON) and the answer shown on this page: a refresh never sends it again. Without
// scripts the plain form POST still works (Turnstile needs scripts anyway).
(async () => {
  const box = document.getElementById('turnstile');
  const form = box.closest('form');
  let widget = null;
  try {
    let r = await fetch('/request-access/key.json', { cache: 'no-cache' });
    if (!r.ok) r = await fetch('/api/request-access', { cache: 'no-store' });
    const { siteKey } = await r.json();
    if (!siteKey) throw new Error('no site key');
    const s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.async = true;
    s.onload = () => { widget = self.turnstile.render(box, { sitekey: siteKey }); };
    document.head.append(s);
  } catch {
    box.textContent = 'The page could not load its check. Please reload.';
  }
  const say = (text) => {
    let p = document.getElementById('ra-msg');
    if (!p) { p = Object.assign(document.createElement('p'), { id: 'ra-msg' }); p.setAttribute('role', 'status'); form.before(p); }
    p.innerHTML = ''; p.append(Object.assign(document.createElement('strong'), { textContent: text }));
  };
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button[type=submit]');
    const data = Object.fromEntries(new FormData(form));
    btn.disabled = true;
    try {
      const r = await fetch('/api/request-access', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
      const j = await r.json().catch(() => ({}));
      say(j.message || `Something went wrong (${r.status}). Please try again.`);
      if (r.ok) form.hidden = true;
    } catch {
      say('Could not send the request. Check the connection and try again.');
    } finally {
      btn.disabled = false;
      try { if (!form.hidden && widget !== null) self.turnstile.reset(widget); } catch {}
    }
  });
})();
