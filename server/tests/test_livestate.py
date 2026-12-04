"""livestate.py (/api/deploy/*) + scripts/deploy_quiet.py asking the server: the 02:00 launchd deploy checks
"is anyone using the app?" over HTTP, because macOS privacy (TCC) keeps launchd jobs out of ~/Documents
(2026-11-30 .. 12-04: "cannot read meowsic.db for edit sessions (authorization denied)" every night)."""
import importlib.util
import json
import os
import socket
import ssl
import subprocess
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from meowsic import livestate
from meowsic.app import create_app
from meowsic.db import connect, now_ms

ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location('deploy_quiet', ROOT / 'scripts' / 'deploy_quiet.py')
dq = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(dq)


@pytest.fixture
def local(app, data):
    livestate.CLIENTS.clear()
    with TestClient(app, client=('127.0.0.1', 50000)) as c:
        yield c
    livestate.CLIENTS.clear()


def test_loopback_only(client, local):
    for path in ('/api/deploy/quiet',):
        assert client.get(path).status_code == 403  # 'testclient' = another device
        assert local.get(path).status_code == 200
    assert client.post('/api/deploy/backup').status_code == 403
    assert client.post('/api/deploy/restart', json={}).status_code == 403


def test_quiet_lists_sessions_and_clients(app, data, local):
    c = connect(app.state.cfg)
    c.execute('INSERT INTO edit_session(id, item_id, started_at, beat_at) VALUES (?,?,?,?)', ('s-1', 'm-live', now_ms() - 60_000, now_ms() - 5_000))
    c.execute('INSERT INTO edit_session(id, item_id, started_at, beat_at) VALUES (?,?,?,?)', ('s-2', 'm-old', now_ms() - 900_000, now_ms() - 300_000))
    c.commit(); c.close()
    with TestClient(app, client=('192.168.1.11', 1)) as ipad:
        ipad.get('/api/items')
        ipad.get('/api/health')  # a background poll: not "activity"
    with TestClient(app, client=('100.119.142.72', 1)) as phone:
        phone.get('/api/health')
    d = local.get('/api/deploy/quiet').json()
    assert [s['itemId'] for s in d['sessions']] == ['m-live']
    cl = {x['ip']: x for x in d['clients']}
    assert cl['192.168.1.11']['lastRequest'] and cl['192.168.1.11']['lastWrite'] is None
    assert cl['100.119.142.72']['lastRequest'] is None
    assert d['now'] - d['startedAt'] >= 0
    # deploy_quiet reads it: the session and the iPad block; this Mac's own address doesn't
    s, up, req, wr, who = dq.from_server(d, set())
    assert [x[0] for x in s] == ['m-live'] and req is not None and req < 60 and who == '192.168.1.11' and wr is None


def test_backup_endpoint(app, data, local):
    r = local.post('/api/deploy/backup').json()
    f = Path(r['file'])
    assert r['ok'] and f.parent == data / 'backups' and f.name.startswith('pre-deploy-') and f.stat().st_size > 0


def test_restart_refuses_while_a_job_runs_and_when_not_restartable(app, data, local, monkeypatch):
    called = []
    monkeypatch.setattr(livestate, '_stop_soon', lambda *a: called.append(1))
    monkeypatch.setattr(livestate, 'SERVER', object())
    livestate.RESTART.clear()
    assert local.post('/api/deploy/restart', json={}).status_code == 409  # TestClient app: not started by __main__
    app.state.restartable = True
    c = connect(app.state.cfg)
    c.execute("INSERT INTO job(id, kind, title, outputs, status, started_at) VALUES ('job-x','transcribe','t','[]','running',?)", (now_ms(),))
    c.commit()
    r = local.post('/api/deploy/restart', json={})
    assert r.status_code == 409 and 'job' in r.json()['detail'] and not called
    c.execute("UPDATE job SET status='done'"); c.commit(); c.close()
    assert local.post('/api/deploy/restart', json={}).json()['restarting'] and called and livestate.RESTART.is_set()
    livestate.RESTART.clear()


def test_mirror_ca(tmp_path, monkeypatch, data):
    monkeypatch.setenv('MEOWSIC_STATE_DIR', str(tmp_path / 'state'))
    (data / 'certs').mkdir()
    (data / 'certs' / 'meowsic-ca.pem').write_text('CA1')
    create_app(data, background=False)
    assert (tmp_path / 'state' / 'meowsic-ca.pem').read_text() == 'CA1'
    (data / 'certs' / 'meowsic-ca.pem').write_text('CA2')
    create_app(data, background=False)
    assert (tmp_path / 'state' / 'meowsic-ca.pem').read_text() == 'CA2'


def test_background_rule_matches_deploy_quiet():
    for p in ('/api/health', '/api/jobs', '/sw.js', '/api/items/m-1/editsession', '/api/items/m-1/editsession/end'):
        assert livestate.BACKGROUND.match(p) and dq.BACKGROUND.match(p)
    for p in ('/api/items', '/api/items/m-1/pages/1', '/', '/api/failures'):
        assert not livestate.BACKGROUND.match(p) and not dq.BACKGROUND.match(p)


# ---- deploy_quiet over HTTP ----

class _Fake(BaseHTTPRequestHandler):
    answer = (200, {})

    def do_GET(self):
        code, body = type(self).answer
        b = json.dumps(body).encode()
        self.send_response(code); self.send_header('Content-Type', 'application/json'); self.end_headers(); self.wfile.write(b)

    def log_message(self, *a): pass


@pytest.fixture
def fake():
    srv = ThreadingHTTPServer(('127.0.0.1', 0), _Fake)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield srv, f'http://127.0.0.1:{srv.server_address[1]}'
    srv.shutdown()


def _state(up=3600, sessions=(), clients=()):
    now = time.time()
    return {'now': now, 'startedAt': now - up, 'ttlS': 120, 'sessions': list(sessions), 'clients': list(clients)}


def _nodata(tmp_path):
    """A data folder no one can read (as for launchd): any file read fails the check."""
    d = tmp_path / 'locked'
    d.mkdir(exist_ok=True)
    (d / 'meowsic.db').write_bytes(b'not a database' * 400)
    return d


def test_server_answer_needs_no_files(tmp_path, fake):
    srv, url = fake
    _Fake.answer = (200, _state(clients=[{'ip': '127.0.0.1', 'lastRequest': time.time(), 'lastWrite': time.time()}]))
    info = {}
    assert dq.check(_nodata(tmp_path), url=url, info=info) == [] and info['source'] == 'server'


def test_server_answer_blocks(tmp_path, fake):
    srv, url = fake
    t = time.time()
    _Fake.answer = (200, _state(sessions=[{'itemId': 'm-1', 'beatAt': 1}],
                                clients=[{'ip': '192.168.1.11', 'lastRequest': t - 30, 'lastWrite': t - 30}]))
    why = dq.check(_nodata(tmp_path), url=url)
    assert len(why) == 3 and 'edit session' in why[0] and '5 quiet minutes' in why[1] and '2 minutes' in why[2]
    _Fake.answer = (200, _state(clients=[{'ip': '192.168.1.11', 'lastRequest': t - 30, 'lastWrite': None}]))
    assert dq.check(_nodata(tmp_path), own=['192.168.1.11'], url=url) == []  # this Mac's own address


def test_fresh_server_is_not_quiet(tmp_path, fake):
    srv, url = fake
    _Fake.answer = (200, _state(up=40))
    why = dq.check(_nodata(tmp_path), url=url)
    assert len(why) == 1 and 'started 40 s ago' in why[0]


def test_old_server_falls_back_to_files_and_fails_closed(tmp_path, fake, monkeypatch, capsys):
    srv, url = fake
    _Fake.answer = (404, {'detail': 'Not Found'})
    monkeypatch.setattr(dq, '_run', lambda cmd: '')
    assert dq.main([str(_nodata(tmp_path)), '--url', url]) == 2  # launchd: the files can't be read -> refuse
    assert capsys.readouterr().err.startswith('deploy_quiet: cannot check')
    ok = tmp_path / 'ok'
    ok.mkdir()
    info = {}
    assert dq.check(ok, url=url, info=info) == [] and info['source'] == 'files' and 'HTTP 404' in info['fallback']


def test_bad_answers_fail_closed(tmp_path, fake, monkeypatch, capsys):
    srv, url = fake
    monkeypatch.setattr(dq, '_run', lambda cmd: '')
    for ans in ((500, {}), (200, {'ok': True}), (403, {})):
        _Fake.answer = ans
        assert dq.main([str(tmp_path), '--url', url]) == 2, ans
        assert 'cannot check' in capsys.readouterr().err


def test_no_server_uses_files(tmp_path):
    s = socket.socket(); s.bind(('127.0.0.1', 0)); port = s.getsockname()[1]; s.close()
    info = {}
    assert dq.check(tmp_path, url=f'http://127.0.0.1:{port}', info=info) == [] and info['source'] == 'files'


def test_find_ca(tmp_path, monkeypatch):
    monkeypatch.setattr(dq, 'CA_PLACES', (tmp_path / 'a.pem', tmp_path / 'b.pem'))
    monkeypatch.delenv('MEOWSIC_CA', raising=False)
    assert dq.find_ca() is None
    (tmp_path / 'b.pem').write_text('x')
    assert dq.find_ca() == str(tmp_path / 'b.pem')
    (tmp_path / 'a.pem').write_text('x')
    assert dq.find_ca() == str(tmp_path / 'a.pem')


# ---- the real restart: same pid, new process image, same command line ----

def _free_port():
    s = socket.socket(); s.bind(('127.0.0.1', 0)); p = s.getsockname()[1]; s.close()
    return p if p > 5300 else _free_port()


def _get(url, timeout=2):
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(url, timeout=timeout) as r:
        return json.loads(r.read().decode())


def test_restart_reexecutes_in_place(tmp_path):
    port = _free_port()
    env = {**os.environ, 'MEOWSIC_STATE_DIR': str(tmp_path / 'state'), 'MEOWSIC_CERT': '', 'MEOWSIC_KEY': ''}
    log = open(tmp_path / 'server.log', 'w')
    p = subprocess.Popen([sys.executable, '-m', 'meowsic', '--host', '127.0.0.1', '--port', str(port), '--data', str(tmp_path / 'data')],
                         cwd=ROOT / 'server', env=env, stdout=log, stderr=subprocess.STDOUT)
    base = f'http://127.0.0.1:{port}'
    try:
        for _ in range(100):
            try: before = _get(base + '/api/deploy/quiet'); break
            except OSError: time.sleep(0.2)
        else: pytest.fail('server did not start')
        req = urllib.request.Request(base + '/api/deploy/restart', data=b'{}', method='POST', headers={'Content-Type': 'application/json'})
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=5) as r:
            assert json.loads(r.read())['pid'] == p.pid
        after = None
        for _ in range(150):
            time.sleep(0.2)
            assert p.poll() is None, (tmp_path / 'server.log').read_text()[-2000:]
            try:
                d = _get(base + '/api/deploy/quiet')
                if d['startedAt'] > before['startedAt']: after = d; break
            except OSError:
                pass
        assert after, (tmp_path / 'server.log').read_text()[-2000:]
        assert p.poll() is None  # the same process (pid) runs the new server
        assert 're-executing' in (tmp_path / 'server.log').read_text()
    finally:
        p.terminate()
        try: p.wait(15)
        except subprocess.TimeoutExpired: p.kill()
        log.close()
