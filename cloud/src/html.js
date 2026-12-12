// Server-rendered pages (request access, admin): every value goes through esc(). Titles come from Facebook /
// YouTube and emails / user agents from strangers, so nothing is trusted.
export const esc = (s) => String(s ?? '').replace(/[&<>"'`=]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;', '=': '&#61;' }[c]));

const STYLE = `body{font:15px/1.45 -apple-system,system-ui,sans-serif;margin:0;background:#f6f6f4;color:#222}
main{max-width:980px;margin:0 auto;padding:20px}h1{font-size:22px}h2{font-size:17px;margin-top:28px}
table{border-collapse:collapse;width:100%;background:#fff}td,th{border-bottom:1px solid #e3e3e0;padding:6px 8px;text-align:left;vertical-align:top;font-size:13px}
th{background:#f0efe9}form.inline{display:inline}button{font:inherit;padding:6px 12px;border-radius:8px;border:1px solid #bbb;background:#fff;cursor:pointer}
button.danger{border-color:#c44;color:#a22}button.ok{border-color:#2a7;color:#175}.muted{color:#777}.card{background:#fff;border-radius:12px;padding:16px;margin:12px 0}
input,textarea{font:inherit;padding:8px;border:1px solid #bbb;border-radius:8px;width:100%;box-sizing:border-box}nav a{margin-right:14px}
pre{white-space:pre-wrap;background:#fff;padding:12px;border-radius:8px}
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
