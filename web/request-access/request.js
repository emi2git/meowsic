// Request access (static page): the Turnstile widget with this site's key. The key comes from key.json next to this
// file, a static file made at deploy (cloud/SETUP.md step 7, git-ignored); without it (dev) from GET
// /api/request-access (the Worker's TURNSTILE_SITE_KEY: one Worker run per page view).
(async () => {
  const box = document.getElementById('turnstile');
  try {
    let r = await fetch('/request-access/key.json', { cache: 'no-cache' });
    if (!r.ok) r = await fetch('/api/request-access', { cache: 'no-store' });
    const { siteKey } = await r.json();
    if (!siteKey) throw new Error('no site key');
    const s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.async = true;
    s.onload = () => self.turnstile.render(box, { sitekey: siteKey });
    document.head.append(s);
  } catch {
    box.textContent = 'The page could not load its check. Please reload.';
  }
})();
