// A small stand-in for the cloud store (stream M-CF's Worker) for the engine e2e (tests/e2e/engineedit.mjs): serves
// web/ and only the API the browser engine needs. It never runs a score op: if the page sends an editnotes request
// here, that is counted (and answered 410), so the test sees the edits really ran in the browser.
//   GET  /api/health                      {ok: true, cloud: true}  (-> store engine mode 'browser')
//   GET  /api/backup                      the library (the scores given)
//   GET  /api/items/{id}/musicxml         text + ETag "<n>"
//   PUT  /api/items/{id}/musicxml         If-Match must be the current ETag, else 412; 423 when another session holds
//                                         the lock (X-Edit-Session); -> {ok, item} + the new ETag
//   POST /api/items {fromItemId, musicxmlText, title?}  a new version
//   POST /api/items/{id}/editsession(/end), …/editnotes/draft (GET / POST / DELETE): accepted, nothing kept
// startStub({items: [{item, xml}]}) -> {url, port, scores: Map id -> {xml, etag, item}, log: [requests], close()}
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.wasm': 'application/wasm', '.zip': 'application/zip', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg' };

export function startStub({ items = [] } = {}) {
  const scores = new Map(items.map(({ item, xml }) => [item.id, { item: { ...item }, xml, etag: 1 }]));
  const log = [];
  let lock = null; // {item, session}: a session another device holds
  const read = (req) => new Promise((res) => { const b = []; req.on('data', (c) => b.push(c)); req.on('end', () => res(Buffer.concat(b).toString('utf8'))); });
  const json = (res, code, body, headers = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers }); res.end(JSON.stringify(body)); };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = decodeURIComponent(url.pathname);
    if (p.startsWith('/api/')) {
      const body = await read(req);
      log.push({ method: req.method, path: p, ifMatch: req.headers['if-match'] || null });
      if (p === '/api/health') return json(res, 200, { ok: true, cloud: true });
      if (p === '/api/backup') return json(res, 200, { items: [...scores.values()].map((s) => s.item), tags: [] });
      let m = p.match(/^\/api\/items\/([^/]+)\/musicxml$/);
      if (m) {
        const s = scores.get(m[1]);
        if (!s) return json(res, 404, { detail: 'No MusicXML' });
        if (req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'application/vnd.recordare.musicxml+xml', ETag: `"${s.etag}"`, 'Cache-Control': 'no-store' }); return res.end(s.xml); }
        if (req.method === 'PUT') {
          if (lock && lock.item === m[1] && req.headers['x-edit-session'] !== lock.session) return json(res, 423, { detail: 'Someone is editing this score' });
          if (req.headers['if-match'] !== `"${s.etag}"`) return json(res, 412, { detail: 'Changed meanwhile' });
          s.xml = body; s.etag++; s.item.updatedAt = Date.now(); s.what = decodeURIComponent(req.headers['x-meowsic-what'] || '');
          return json(res, 200, { ok: true, item: s.item }, { ETag: `"${s.etag}"` });
        }
      }
      if (p === '/api/items' && req.method === 'POST') {
        const b = JSON.parse(body || '{}'), from = scores.get(b.fromItemId);
        const item = { ...(from?.item || {}), id: `m-new${scores.size}`, title: b.title || from?.item.title, createdAt: Date.now(), updatedAt: Date.now() };
        scores.set(item.id, { item, xml: b.musicxmlText, etag: 1, note: b.note });
        return json(res, 200, { ok: true, item });
      }
      if (/\/editnotes(\/preview|\/clip)?$/.test(p) && req.method === 'POST') return json(res, 410, { detail: 'The cloud store runs no score ops' });
      if (/\/editsession(\/end)?$/.test(p)) return json(res, 200, { ok: true, active: false, sessions: [] });
      if (/\/editnotes\/draft/.test(p)) return json(res, 200, req.method === 'GET' ? { drafts: [] } : { ok: true });
      if (req.method === 'GET') return json(res, 200, p.endsWith('s') ? [] : {});
      return json(res, 404, { detail: 'Not in the stub' });
    }
    const f = path.join(WEB, p === '/' ? 'index.html' : p);
    if (!f.startsWith(WEB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    ok({ url: `http://127.0.0.1:${port}/`, port, scores, log, lockBy: (item, session) => { lock = item ? { item, session } : null; },
      close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) });
  }));
}
