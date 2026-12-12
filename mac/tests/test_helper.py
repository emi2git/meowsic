"""mac/helper.py against the fake Worker: real runners.py code with stub engines, plus the hostile-input rules."""
import io
import json
import os
import subprocess
import threading
import time
from pathlib import Path

import pytest

import helper
from conftest import MAC, PY

TINY = (MAC / 'tests' / 'stub_engines' / 'tiny.musicxml').read_bytes()


def png_bytes():
    from PIL import Image
    im = Image.new('RGB', (400, 300), 'white')
    for x in range(40, 360): im.putpixel((x, 150), (0, 0, 0))
    b = io.BytesIO(); im.save(b, 'PNG')
    return b.getvalue()


def run_helper(env, *args, timeout=120):
    return subprocess.run([str(PY), str(MAC / 'helper.py'), '--once', *args], env=env, capture_output=True, text=True, timeout=timeout)


def leftovers(env):
    root = Path(env['TMPDIR']) / 'meowsic-helper'
    return list(root.iterdir()) if root.exists() else []


# ---------- rules (no server) ----------

@pytest.mark.parametrize('url,ok', [
    ('https://www.youtube.com/watch?v=abc', True), ('youtu.be/abc', True), ('http://m.facebook.com/x/videos/1', True),
    ('https://music.youtube.com/watch?v=1', True), ('https://evil.com/youtube.com/x', False), ('https://youtube.com.evil.com/x', False),
    ('https://user:pw@youtube.com/x', False), ('https://youtube.com:8443/x', False), ('file:///etc/passwd', False),
    ('https://youtube.com/x y', False), ('-oProxyCommand=x', False), ('https://notyoutube.com/x', False), (None, False),
    # security review F9: backslash / odd characters in the host, encoded slashes, open redirects, any-subdomain
    ('https://evil.com\\.youtube.com/', False), ('https://evil.com;.youtube.com/', False), ('https://evil.com%2f.youtube.com/', False),
    ('https://www.youtube.com/watch%2f..%2fx', False), ('https://www.youtube.com/redirect?q=https://evil.com', False),
    ('https://l.facebook.com/l.php?u=https://evil.com', False), ('https://www.facebook.com/l.php?u=https://evil.com', False),
    ('https://evil.youtube.com/watch?v=1', False), ('https://www.youtube.com./watch?v=1', True), ('https://WWW.YouTube.com/watch?v=1', True),
])
def test_allowed_link(url, ok):
    if ok: assert helper.allowed_link(url, helper.DEFAULT_HOSTS).startswith('https://')
    else:
        with pytest.raises(helper.BadJob): helper.allowed_link(url, helper.DEFAULT_HOSTS)


def test_outside_dtd_and_extractors(tmp_path):
    ok = tmp_path / 'ok.musicxml'
    ok.write_bytes(b'<?xml version="1.0"?><!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 3.1 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd"><score-partwise/>')
    helper.sniff(ok, '.musicxml')
    for bad in (b'<?xml version="1.0"?><!DOCTYPE score-partwise SYSTEM "file:///etc/passwd"><score-partwise/>',
                b'<?xml version="1.0"?><!DOCTYPE score-partwise PUBLIC "x" "http://evil.example.com/a.dtd"><score-partwise/>',
                b'<?xml version="1.0"?><!DOCTYPE x [<!entity a "b">]><score-partwise/>'):
        f = tmp_path / 'bad.musicxml'; f.write_bytes(bad)
        with pytest.raises(helper.BadJob): helper.sniff(f, '.musicxml')
    import sys
    sys.path.insert(0, str(MAC.parent / 'transcribe'))
    from pipeline import stages
    os.environ['MEOWSIC_YTDLP_EXTRACTORS'] = helper.YTDLP_EXTRACTORS
    try: assert stages._ytdlp('https://youtu.be/x')[-2:] == ['--use-extractors', 'youtube,facebook']
    finally: del os.environ['MEOWSIC_YTDLP_EXTRACTORS']
    assert '--use-extractors' not in stages._ytdlp('https://youtu.be/x')  # the Mac app itself: unchanged


def test_client_never_follows_redirects(tmp_path):
    """F3: a 3xx (to another host, or to http) is an error; the token / Access secret never leave base_url."""
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from common import Client, HTTPError
    seen = []

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def do_POST(self): self.do_GET()
        def do_GET(self):
            seen.append((self.path, self.headers.get('Authorization'), self.headers.get('CF-Access-Client-Secret')))
            if self.path.startswith('/api/'):
                self.send_response(307); self.send_header('Location', f'http://127.0.0.1:{self.server.server_address[1]}/stolen'); self.end_headers()
            else:
                self.send_response(200); self.end_headers(); self.wfile.write(b'{}')
    srv = ThreadingHTTPServer(('127.0.0.1', 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        cl = Client(f'http://127.0.0.1:{srv.server_address[1]}', 't' * 40, 'id', 'secret')
        for m in ('GET', 'POST'):
            with pytest.raises(HTTPError) as e: cl.json(m, '/api/mac/jobs/claim', {'kinds': []} if m == 'POST' else None)
            assert e.value.status == 307
        assert all(p.startswith('/api/') for p, _, _ in seen)  # nothing reached /stolen
    finally:
        srv.shutdown(); srv.server_close()


def test_params_and_inputs_rules():
    h = helper.DEFAULT_HOSTS
    p = helper.clean_params('sing', {'title': 'A\x00b', 'params': {'voice': 'zh_target', 'octave': 1, 'evil': 'x'}}, h)
    assert p == {'title': 'A b', 'voice': 'zh_target', 'octave': 1}
    for bad in ({'voice': '../x'}, {'octave': 5}, {'octave': True}):
        with pytest.raises(helper.BadJob): helper.clean_params('sing', {'params': bad}, h)
    with pytest.raises(helper.BadJob): helper.clean_params('transcribe', {'params': {'outputs': ['piano']}}, h)
    with pytest.raises(helper.BadJob): helper.clean_params('transcribe', {'params': {'url': 'https://evil.com/x'}}, h)
    good = {'name': 'p.jpg', 'key': 'jobs/j/in/p.jpg', 'size': 10, 'sha256': 'a' * 64}
    assert helper.check_inputs('omr', [good])[0]['local'] == 'in-1.jpg'
    for bad in ([], [good] * 61, [{**good, 'name': 'p.exe'}], [{**good, 'key': '../x'}], [{**good, 'size': 41 << 20}],
                [{**good, 'sha256': 'x'}], [{**good, 'size': True}]):
        with pytest.raises(helper.BadJob): helper.check_inputs('omr', bad)


# ---------- whole jobs through the fake Worker ----------

def test_transcribe_link(fake, helper_env):
    jid = fake.add_job('transcribe', {'url': 'https://youtu.be/abc123', 'outputs': ['original', 'lead'], 'artist': 'Someone', 'tags': ['Pop']})
    r = run_helper(helper_env)
    assert r.returncode == 0, r.stderr
    j = fake.jobs[jid]
    assert j['status'] == 'done', (j['error'], r.stderr[-2000:])
    vs = {s['version']: s for s in j['result']['scores']}
    assert set(vs) == {'original', 'lead'}
    assert vs['original']['sourceUrl'] == 'https://youtu.be/abc123' and vs['original']['source'] == 'YouTube'
    assert vs['original']['key'] == 'C' and vs['original']['artist'] == 'Someone'
    assert set(j['files']) == {'original.musicxml', 'original.mid', 'lead.musicxml', 'lead.mid'}
    assert b'Transcribed by Meowsic' in j['files']['original.musicxml']  # the runner's own credits
    assert not leftovers(helper_env)


def test_transcribe_audio_upload(fake, helper_env):
    jid = fake.add_job('transcribe', {'outputs': ['original']}, files=[('song.m4a', b'\x00\x00\x00\x18ftypM4A fake audio')])
    assert run_helper(helper_env).returncode == 0
    j = fake.jobs[jid]
    assert j['status'] == 'done' and j['result']['scores'][0]['source'] == 'Audio file'
    assert j['result']['scores'][0]['sourceUrl'] == ''


def test_inputs_without_sha256_are_refused(fake, helper_env):
    """Every input carries its sha256 (the app's, for uploads): one without is refused, never run."""
    data = b'\x00\x00\x00\x18ftypM4A fake audio'
    fake.put_r2('jobs/x/in/upload.m4a', data)
    jid = fake.add_job('transcribe', {'outputs': ['original']}, inputs=[{'name': 'upload.m4a', 'key': 'jobs/x/in/upload.m4a', 'size': len(data), 'sha256': ''}])
    assert run_helper(helper_env).returncode == 0
    assert fake.jobs[jid]['status'] == 'failed' and 'sha256' in fake.jobs[jid]['error']
    with pytest.raises(helper.BadJob): helper.check_inputs('omr', [{'name': 'p.png', 'key': 'k/p.png', 'size': 9, 'sha256': ''}])


def test_upload_with_a_wrong_client_sha256_fails_the_job(fake, helper_env):
    """The Worker does not hash uploads: it stores the SHA-256 the app sent (X-Content-Sha256). A wrong one (a buggy or
    lying client, or bytes changed on the way) must fail the job after the download, never run the engine on it."""
    import hashlib
    data = b'\x00\x00\x00\x18ftypM4A some uploaded audio'
    fake.put_r2('jobs/up/in/upload.m4a', data)
    wrong = hashlib.sha256(data + b'!').hexdigest()  # well-formed, but not these bytes
    jid = fake.add_job('transcribe', {'upload': 'upload.m4a', 'outputs': ['original']},
                       inputs=[{'name': 'upload.m4a', 'key': 'jobs/up/in/upload.m4a', 'size': len(data), 'sha256': wrong}])
    assert run_helper(helper_env).returncode == 0
    j = fake.jobs[jid]
    assert j['status'] == 'failed' and 'sha256' in j['error'] and not j.get('result')
    # the same upload with the right client hash runs
    ok = fake.add_job('transcribe', {'upload': 'upload.m4a', 'outputs': ['original']},
                      inputs=[{'name': 'upload.m4a', 'key': 'jobs/up/in/upload.m4a', 'size': len(data), 'sha256': hashlib.sha256(data).hexdigest()}])
    assert run_helper(helper_env).returncode == 0
    assert fake.jobs[ok]['status'] == 'done'


def test_omr_pages(fake, helper_env):
    page = png_bytes()
    jid = fake.add_job('omr', {'sheetTitle': 'Sheet', 'tags': ['Kids']}, files=[('p1.png', page), ('p2.png', page)])
    r = run_helper(helper_env)
    j = fake.jobs[jid]
    assert j['status'] == 'done', (j['error'], r.stderr[-2000:])
    s = j['result']['scores'][0]
    assert s['version'] == 'original' and 'From a sheet' in s['tags']
    assert s['files']['check'] == 'original.check.json' and s['files']['checkPages'] == ['original.check-p1.jpg']
    chk = json.loads(j['files']['original.check.json'])
    assert chk['pages'][0]['file'] == 'original.check-p1.jpg' and 'sheetId' not in chk
    assert j['files']['original.check-p1.jpg'][:3] == b'\xff\xd8\xff'


def test_sing(fake, helper_env):
    jid = fake.add_job('sing', {'voice': 'zh_target', 'octave': 0, 'bpm': 90}, files=[('score.musicxml', TINY)])
    run_helper(helper_env)
    j = fake.jobs[jid]
    assert j['status'] == 'done', j['error']
    assert j['result']['vocal'] == {'files': {'m4a': 'vocal.m4a', 'wav': 'vocal.wav'}, 'bpm': 90.0}
    assert set(j['files']) == {'vocal.m4a', 'vocal.wav'} and 'within 50 cents' in j['result']['message']


def test_version_real_music21(fake, helper_env):
    jid = fake.add_job('version', {'outputs': ['lead'], 'key': 'C', 'bpm': 100}, files=[('score.musicxml', TINY)])
    run_helper(helper_env, timeout=300)
    j = fake.jobs[jid]
    assert j['status'] == 'done', j['error']
    assert [s['version'] for s in j['result']['scores']] == ['lead'] and 'lead.musicxml' in j['files']


@pytest.mark.parametrize('kind,params,files,inputs,why', [
    ('transcribe', {'url': 'https://evil.example/x'}, [], None, 'allowed site'),
    ('omr', {}, [('p.jpg', b'\x89PNG\r\n\x1a\nnot a jpeg')], None, 'not a JPEG'),
    ('sing', {}, [('s.musicxml', b'<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><score-partwise/>')], None, 'entities'),
    ('sing', {}, [('s.musicxml', b'<html>no</html>')], None, 'not MusicXML'),
    ('omr', {}, [], [{'name': 'p.jpg', 'key': 'jobs/x/in/p.jpg', 'size': 10, 'sha256': '0' * 64}], 'size / sha256'),
    ('omr', {}, [], [{'name': 'p.jpg', 'key': 'jobs/x/in/p.jpg', 'size': 5, 'sha256': '0' * 64}], 'larger than 5 bytes'),
    ('omr', {}, [], [{'name': 'p.sh', 'key': 'k', 'size': 5, 'sha256': '0' * 64}], 'not allowed'),
    ('transcribe', {}, [], None, 'no link'),
])
def test_hostile_jobs_refused(fake, helper_env, kind, params, files, inputs, why):
    if inputs and inputs[0]['key'].startswith('jobs/x'):
        fake.put_r2('jobs/x/in/p.jpg', b'\xff\xd8\xff\xe0abcdef')  # 10 bytes: wrong sha256, or more than declared
    jid = fake.add_job(kind, params, files=files, inputs=inputs)
    run_helper(helper_env)
    j = fake.jobs[jid]
    assert j['status'] == 'failed' and why in j['error'], j['error']
    assert not j['files'] and not leftovers(helper_env)


def test_runner_failure_reported(fake, helper_env):
    jid = fake.add_job('transcribe', {'url': 'https://youtu.be/fail'})
    run_helper(helper_env)
    assert fake.jobs[jid]['status'] == 'failed' and 'stub failure' in fake.jobs[jid]['error']


def test_cancel_in_the_cloud_stops_the_runner(fake, helper_env):
    jid = fake.add_job('omr', {}, files=[('p.png', png_bytes())])
    env = {**helper_env, 'STUB_SLOW': '1'}
    p = subprocess.Popen([str(PY), str(MAC / 'helper.py'), '--once'], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    t0 = time.time()
    while not fake.jobs[jid]['beats'] and time.time() - t0 < 60: time.sleep(0.2)
    assert fake.jobs[jid]['beats'], 'no heartbeat'
    fake.jobs[jid]['cancel'] = True
    out = p.communicate(timeout=90)[0]
    assert p.returncode == 0, out
    assert fake.jobs[jid]['status'] == 'running' and not fake.jobs[jid]['files']  # nothing reported for a job no longer ours
    assert 'lease lost or cancelled' in out and not leftovers(helper_env)
    assert any(b.get('progress') is not None for b in fake.jobs[jid]['beats'])


def test_timeout(fake, helper_env):
    jid = fake.add_job('omr', {}, files=[('p.png', png_bytes())])
    run_helper({**helper_env, 'STUB_SLOW': '1', 'MEOWSIC_HELPER_TIMEOUT': '3'})
    assert fake.jobs[jid]['status'] == 'failed' and 'took longer' in fake.jobs[jid]['error']
    assert not leftovers(helper_env)


def test_nothing_waiting_and_wrong_token(fake, helper_env):
    assert run_helper(helper_env).returncode == 0
    assert run_helper({**helper_env, 'MEOWSIC_HELPER_TOKEN': 'wrong'}).returncode == 2


def test_access_headers_sent(helper_env):
    from fake_cloud import Fake
    f = Fake(access=('cid', 'csecret'))
    try:
        env = {**helper_env, 'MEOWSIC_CLOUD_URL': f.url}
        assert run_helper(env).returncode == 2  # no Access headers: refused
        jid = f.add_job('sing', {}, files=[('s.musicxml', TINY)])
        assert run_helper({**env, 'MEOWSIC_ACCESS_ID': 'cid', 'MEOWSIC_ACCESS_SECRET': 'csecret'}).returncode == 0
        assert f.jobs[jid]['status'] == 'done'
    finally:
        f.close()


# helper.py --check with the Keychain stubbed to "no item" (never the real Keychain: on the user's Mac it holds the
# real helper items, and a test must not read them)
NO_KEYCHAIN = ("import runpy, sys; sys.path.insert(0, sys.argv[1]); import common; "
               "common.keychain = lambda service, account: None; "
               "sys.argv = [sys.argv[2], '--check']; runpy.run_path(sys.argv[0], run_name='__main__')")


def test_env_tokens_never_for_a_real_url(helper_env):
    env = {**helper_env, 'MEOWSIC_CLOUD_URL': 'https://meowsic.example.com', 'MEOWSIC_HELPER_STUB_ENGINES': ''}
    r = subprocess.run([str(PY), '-c', NO_KEYCHAIN, str(MAC), str(MAC / 'helper.py')], env={**env, 'PATH': '/usr/bin:/bin'}, capture_output=True, text=True)
    # no Keychain item (stubbed): the env token is not used for a non-local URL
    assert r.returncode == 2 and 'Keychain item missing' in r.stderr
    r = subprocess.run([str(PY), str(MAC / 'helper.py'), '--check'], env={**env, 'MEOWSIC_CLOUD_URL': 'http://meowsic.example.com'},
                       capture_output=True, text=True)
    assert r.returncode == 2 and 'https' in r.stderr


def test_lock_one_copy_only(fake, helper_env):
    import fcntl
    state = Path(os.environ['MEOWSIC_STATE_DIR'])
    state.mkdir(parents=True, exist_ok=True)
    with open(state / '.mac-helper.lock', 'a+') as f:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        r = run_helper(helper_env)
    assert r.returncode == 2 and 'another copy' in r.stderr


def test_log_has_no_titles(fake, helper_env):
    fake.add_job('sing', {}, files=[('s.musicxml', TINY)], title='SECRET-TITLE-XYZ')
    run_helper(helper_env)
    logf = Path(os.environ['MEOWSIC_MAC_LOG_DIR']) / 'helper.log'
    assert logf.is_file() and 'SECRET-TITLE-XYZ' not in logf.read_text()
