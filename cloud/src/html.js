// Server-rendered pages (request access, admin): every value goes through esc(). Titles come from Facebook /
// YouTube and emails / user agents from strangers, so nothing is trusted.
export const esc = (s) => String(s ?? '').replace(/[&<>"'`=]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;', '=': '&#61;' }[c]));

// the app's look (web/css/app.css: the same colours, font, cards, buttons; light + dark) for the few pages the Worker
// renders itself: the one-time Approve / Reject link, Sign out, errors
const STYLE = `:root{--bg:#fff;--bg2:#f3f5f9;--card:#fff;--ink:#292b2c;--mute:#72777f;--line:#e3e7ee;--acc:#f06024;--acc-text:#087bab;--danger:#bb0000;--ok:#0f7a3d;--hi:#fdeae1;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#15181d;--bg2:#1d2128;--card:#22272f;--ink:#eef1f5;--mute:#8f97a3;--line:#2c323b;--acc:#f06a30;--acc-text:#3fb0dd;--danger:#ff6b6b;--ok:#3ccf7a;--hi:#3d2417;color-scheme:dark}}
body{font:15px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;margin:0;background:var(--bg2);color:var(--ink);-webkit-font-smoothing:antialiased}
a{color:var(--acc-text);text-decoration:none}
main{max-width:980px;margin:0 auto;padding:20px}h1{font-size:22px;font-weight:750}h2{font-size:17px;margin-top:28px}
table{border-collapse:collapse;width:100%;background:var(--card);border:1px solid var(--line);border-radius:14px}td,th{border-bottom:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top;font-size:13px}
th{background:var(--bg2);color:var(--mute)}tr.hi td{background:var(--hi)}form.inline{display:inline}button{font:inherit;font-weight:600;padding:6px 14px;min-height:36px;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--ink);cursor:pointer}
button.danger{background:var(--danger);border-color:var(--danger);color:#fff}button.ok{background:var(--acc);border-color:var(--acc);color:#fff}.muted{color:var(--mute)}.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:18px;margin:12px 0}
input,textarea{font:inherit;padding:8px;border:1px solid var(--line);border-radius:10px;width:100%;box-sizing:border-box;background:var(--card);color:var(--ink)}nav a{margin-right:14px;font-weight:600}
pre{white-space:pre-wrap;background:var(--bg2);padding:12px;border-radius:10px}
@media (max-width:760px){main{padding:14px}table{display:block;overflow-x:auto;-webkit-overflow-scrolling:touch}th{white-space:nowrap}td{min-width:6em;max-width:15em;overflow-wrap:anywhere}nav a{display:inline-block;margin:0 12px 6px 0}}`;

export const STYLE_HASH_SOURCE = STYLE;

/** A whole page. `head` extra (e.g. Turnstile script). */
export function page(title, body, { head = '', status = 200, headers = {} } = {}) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title><style>${STYLE}</style>${head}</head><body><main>${body}</main></body></html>`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
}

export const adminNav = () => `<nav><a href="/admin">Usage</a><a href="/admin/requests">Requests</a><a href="/admin/users">Users</a><a href="/admin/devices">Devices</a><a href="/admin/mail">Mail</a><a href="/">App</a></nav>`;

export const fmtTime = (ms) => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '—');
