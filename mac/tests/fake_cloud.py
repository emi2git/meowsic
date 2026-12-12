"""A fake of the Worker's `/api/mac/*` contract for tests (local HTTP on a free port, nothing else).

Jobs live in memory, R2 is a dict, D1 is an in-memory SQLite. Tokens: HELPER for jobs / files, BACKUP for backup/*;
both also need the Access service-token headers when `access` is set.
"""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from helper import RESULT_NAMES  # noqa: E402

HELPER, BACKUP = 'helper-test-token', 'backup-test-token'


class Fake:
    def __init__(self, access=None, r2_page=3):
        self.jobs, self.r2, self.lock = {}, {}, threading.Lock()
        self.d1 = sqlite3.connect(':memory:', check_same_thread=False)
        self.access, self.r2_page, self.n = access, r2_page, 0
        self.requests = []
        self.meter = {'month': time.strftime('%Y-%m', time.gmtime()), 'bytes': 0, 'classA': 0, 'classB': 0,
                      'caps': {'bytes': 7 * 1000 ** 3, 'classA': 400_000, 'classB': 4_000_000}}
        self.srv = ThreadingHTTPServer(('127.0.0.1', 0), self._handler())
        self.url = f'http://127.0.0.1:{self.srv.server_address[1]}'
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def close(self):
        self.srv.shutdown(); self.srv.server_close()

    # ----- test controls -----
    def put_r2(self, key, data: bytes):
        self.r2[key] = {'data': data, 'etag': hashlib.md5(data).hexdigest(), 'uploaded': time.strftime('%Y-%m-%dT%H:%M:%SZ')}

    def add_job(self, kind, params=None, files=(), title='Test song', inputs=None):
        self.n += 1
        jid = f'job{self.n:04d}'
        ins = []
        for name, data in files:
            key = f'jobs/{jid}/in/{name}'
            self.put_r2(key, data)
            ins.append({'name': name, 'key': key, 'size': len(data), 'sha256': hashlib.sha256(data).hexdigest()})
        self.jobs[jid] = {'id': jid, 'kind': kind, 'title': title, 'params': params or {}, 'inputs': inputs if inputs is not None else ins,
                          'status': 'queued', 'beats': [], 'files': {}, 'result': None, 'error': None, 'cancel': False}
        return jid

    # ----- server -----
    def _handler(self):
        fake = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a): pass

            def _send(self, st, body=None, raw=None, ctype='application/json'):
                data = raw if raw is not None else (json.dumps(body).encode() if body is not None else b'')
                self.send_response(st)
                self.send_header('Content-Type', ctype); self.send_header('Content-Length', str(len(data)))
                self.end_headers(); self.wfile.write(data)

            def _auth(self, scope):
                tok = {'helper': HELPER, 'backup': BACKUP}[scope]
                if self.headers.get('Authorization') != f'Bearer {tok}': return False
                if fake.access and (self.headers.get('CF-Access-Client-Id'), self.headers.get('CF-Access-Client-Secret')) != fake.access:
                    return False
                return True

            def _body(self):
                n = int(self.headers.get('Content-Length') or 0)
                return self.rfile.read(n) if n else b''

            def do_GET(self): self._route('GET')
            def do_POST(self): self._route('POST')
            def do_PUT(self): self._route('PUT')

            def _route(self, m):
                u = urllib.parse.urlsplit(self.path)
                path, q = urllib.parse.unquote(u.path), dict(urllib.parse.parse_qsl(u.query))
                fake.requests.append((m, path))
                body = self._body()
                if path.startswith('/api/mac/backup'):
                    if not self._auth('backup'): return self._send(401, {'error': 'no'})
                    return self._backup(m, path, q)
                if not path.startswith('/api/mac/'): return self._send(404, {'error': 'not found'})
                if not self._auth('helper'): return self._send(401, {'error': 'no'})
                with fake.lock:
                    if m == 'POST' and path == '/api/mac/jobs/claim':
                        kinds = json.loads(body or b'{}').get('kinds') or []
                        j = next((j for j in fake.jobs.values() if j['status'] == 'queued' and j['kind'] in kinds), None)
                        if not j: return self._send(204)
                        j['status'], j['lease'] = 'running', f'lease-{j["id"]}'
                        return self._send(200, {'job': {**{k: j[k] for k in ('id', 'kind', 'title', 'params', 'inputs')}, 'lease': j['lease']}, 'leaseSeconds': 6})
                    lease = self.headers.get('X-Lease-Id')  # like the Worker: every job call names the lease it holds
                    mt = re.fullmatch(r'/api/mac/files/(.+)', path)
                    if m == 'GET' and mt:
                        key = mt.group(1)
                        ok = any(j['status'] == 'running' and j.get('lease') == lease and any(i.get('key') == key for i in j['inputs']) for j in fake.jobs.values())
                        if not ok or key not in fake.r2: return self._send(404, {'error': 'no'})
                        return self._send(200, raw=fake.r2[key]['data'], ctype='application/octet-stream')
                    mt = re.fullmatch(r'/api/mac/jobs/([^/]+)/(heartbeat|done|failed|files/(.+))', path)
                    if not mt or mt.group(1) not in fake.jobs: return self._send(404, {'error': 'no job'})
                    j = fake.jobs[mt.group(1)]
                    if j['status'] != 'running' or lease != j.get('lease'): return self._send(409, {'error': 'not running / not your lease', 'lost': True})
                    what = mt.group(2)
                    if what == 'heartbeat':
                        j['beats'].append(json.loads(body or b'{}'))
                        return self._send(200, {'ok': True, 'cancelled': j['cancel']})
                    if what == 'done':
                        j['status'], j['result'] = 'done', json.loads(body)['result']
                        return self._send(200, {'ok': True})
                    if what == 'failed':
                        j['status'], j['error'] = 'failed', json.loads(body)['error']
                        return self._send(200, {'ok': True})
                    name = mt.group(3)
                    if m != 'PUT' or not RESULT_NAMES[j['kind']].fullmatch(name): return self._send(400, {'error': 'bad name'})
                    j['files'][name] = body
                    fake.put_r2(f'jobs/{j["id"]}/out/{name}', body)
                    return self._send(201, {'ok': True})

            def _backup(self, m, path, q):
                d1 = fake.d1
                if path == '/api/mac/backup/tables':
                    ts = [{'name': n, 'sql': s, 'rows': d1.execute(f'SELECT COUNT(*) FROM "{n}"').fetchone()[0]}
                          for n, s in d1.execute("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
                    ix = [r[0] for r in d1.execute("SELECT sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL")]
                    return self._send(200, {'tables': ts, 'indexes': ix})
                mt = re.fullmatch(r'/api/mac/backup/table/(\w+)', path)
                if mt:
                    t = mt.group(1)
                    if not d1.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (t,)).fetchone(): return self._send(404, {})
                    after, lim = int(q.get('after', -1 << 62)), min(int(q.get('limit', 500)), 500)
                    cur = d1.execute(f'SELECT rowid AS _rowid, * FROM "{t}" WHERE rowid > ? ORDER BY rowid LIMIT ?', (after, lim))
                    cols = [c[0] for c in cur.description]
                    rows = [dict(zip(cols, r)) for r in cur.fetchall()]
                    return self._send(200, {'rows': rows, 'next': rows[-1]['_rowid'] if len(rows) == lim else None})
                if path == '/api/mac/backup/meter':
                    return self._send(200, fake.meter)
                if path == '/api/mac/backup/r2':
                    fake.meter['classA'] += 1
                    keys = sorted(fake.r2)
                    i = int(q.get('cursor') or 0)
                    part = keys[i:i + fake.r2_page]
                    more = i + fake.r2_page < len(keys)
                    return self._send(200, {'objects': [{'key': k, 'size': len(fake.r2[k]['data']), 'etag': fake.r2[k]['etag'],
                                                         'uploaded': fake.r2[k]['uploaded']} for k in part],
                                            'cursor': str(i + fake.r2_page) if more else None, 'truncated': more})
                mt = re.fullmatch(r'/api/mac/backup/r2/(.+)', path)
                if mt and mt.group(1) in fake.r2:
                    fake.meter['classB'] += 1
                    return self._send(200, raw=fake.r2[mt.group(1)]['data'], ctype='application/octet-stream')
                return self._send(404, {})
        return H
