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
])
def test_allowed_link(url, ok):
    if ok: assert helper.allowed_link(url, helper.DEFAULT_HOSTS).startswith('https://')
    else:
        with pytest.raises(helper.BadJob): helper.allowed_link(url, helper.DEFAULT_HOSTS)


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


def test_transcribe_upload_without_sha256(fake, helper_env):
    """The Worker does not hash an audio upload (sha256 ''): size only. Pages and scores still need their sha256."""
    data = b'\x00\x00\x00\x18ftypM4A fake audio'
    fake.put_r2('jobs/x/in/upload.m4a', data)
    jid = fake.add_job('transcribe', {'outputs': ['original']}, inputs=[{'name': 'upload.m4a', 'key': 'jobs/x/in/upload.m4a', 'size': len(data), 'sha256': ''}])
    assert run_helper(helper_env).returncode == 0
    assert fake.jobs[jid]['status'] == 'done', fake.jobs[jid]['error']
    with pytest.raises(helper.BadJob): helper.check_inputs('omr', [{'name': 'p.png', 'key': 'k/p.png', 'size': 9, 'sha256': ''}])
    with pytest.raises(helper.BadJob): helper.check_inputs('sing', [{'name': 's.musicxml', 'key': 'k/s.musicxml', 'size': 9, 'sha256': ''}])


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


def test_env_tokens_never_for_a_real_url(helper_env):
    env = {**helper_env, 'MEOWSIC_CLOUD_URL': 'https://meowsic.example.com', 'MEOWSIC_HELPER_STUB_ENGINES': ''}
    r = subprocess.run([str(PY), str(MAC / 'helper.py'), '--check'], env={**env, 'PATH': '/usr/bin:/bin'}, capture_output=True, text=True)
    # the Keychain has no test item: the env token is not used for a non-local URL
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
