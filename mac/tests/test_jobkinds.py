"""The job kinds added for the cloud (cloudflare-features): lyrics, simplepiano (main note), midi, chords, tags,
photos — mac/helper.py against the fake Worker, the existing Python with stub engines (no model, no network, never
the real Photos library: MEOWSIC_FAKE_PHOTOS in the stub engines folder)."""
import hashlib
import io
import json

import pytest

import helper
from conftest import MAC
from test_helper import TINY, png_bytes, run_helper, leftovers


def jbytes(o): return json.dumps(o).encode()


def test_lyrics_makes_a_new_version(fake, helper_env):
    jid = fake.add_job('lyrics', {'sheetTitle': 'Words sheet', 'scoreTitle': 'Song', 'sourceVersion': 'lead', 'tags': ['Piano']},
                       files=[('page-1.png', png_bytes()), ('score.musicxml', TINY)])
    r = run_helper(helper_env, timeout=300)
    j = fake.jobs[jid]
    assert j['status'] == 'done', (j['error'], r.stderr[-2000:])
    s = j['result']['scores'][0]
    assert s['version'] == 'lead' and 'Lyrics added' in s['tags'] and s['files']['musicxml'] == 'lead.musicxml'
    assert b'<lyric' in j['files']['lead.musicxml']
    assert 'placed' in j['result']['message'].lower() or 'words' in j['result']['message'].lower()
    assert not leftovers(helper_env)


def test_simplepiano_main_note(fake, helper_env):
    jid = fake.add_job('simplepiano', {'settings': {'level': 0, 'main': True, 'staccato': True}, 'scoreTitle': 'Song'}, files=[('score.musicxml', TINY)])
    r = run_helper(helper_env, timeout=300)
    j = fake.jobs[jid]
    assert j['status'] == 'done', (j['error'], r.stderr[-2000:])
    s = j['result']['scores'][0]
    assert s['version'] == 'clear' and s['tags'][-1] == 'Simple piano' and 'clear.musicxml' in j['files']
    assert b'Arranged by Meowsic' in j['files']['clear.musicxml']


def test_midi(fake, helper_env):
    jid = fake.add_job('midi', {}, files=[('score.musicxml', TINY)])
    run_helper(helper_env, timeout=300)
    j = fake.jobs[jid]
    assert j['status'] == 'done', j['error']
    assert set(j['files']) == {'score.mid'} and j['files']['score.mid'][:4] == b'MThd'


def test_chords_search_and_fetch(fake, helper_env):
    a = fake.add_job('chords', {'op': 'search', 'q': 'stub song'})
    b = fake.add_job('chords', {'op': 'fetch', 'url': 'https://tabs.ultimate-guitar.com/tab/stub/stub-song-1'})
    run_helper(helper_env); run_helper(helper_env)
    assert fake.jobs[a]['status'] == 'done' and json.loads(fake.jobs[a]['files']['result.json'])['results'][0]['title'] == 'Stub song'
    assert fake.jobs[b]['status'] == 'done' and json.loads(fake.jobs[b]['files']['result.json'])['chordCount'] == 2


@pytest.mark.parametrize('params,why', [
    ({'op': 'fetch', 'url': 'https://evil.example.com/tab/x'}, 'not from an allowed site'),
    ({'op': 'fetch', 'url': 'https://www.youtube.com/watch?v=1'}, 'not from an allowed site'),
    ({'op': 'search', 'q': ''}, 'no search words'),
    ({'op': 'shell', 'q': 'x'}, 'bad chords op'),
])
def test_chords_hostile(fake, helper_env, params, why):
    jid = fake.add_job('chords', params)
    run_helper(helper_env)
    assert fake.jobs[jid]['status'] == 'failed' and why in fake.jobs[jid]['error']


def test_tags_autotag_and_collections(fake, helper_env):
    rows = {'rows': [{'id': f'm-{n}', 'kind': 'score', 'title': f'Song {n}', 'artist': '', 'version': 'original', 'printed': False, 'tags': [], 'page': ''} for n in (1, 2)],
            'vocab': ['Disney', 'Printed', 'Never printed']}
    a = fake.add_job('tags', {'mode': 'autotag'}, files=[('rows.json', jbytes(rows))])
    b = fake.add_job('tags', {'mode': 'collections', 'look': ['printed']}, files=[('rows.json', jbytes(rows))])
    run_helper(helper_env); run_helper(helper_env)
    ra = json.loads(fake.jobs[a]['files']['result.json'])
    assert fake.jobs[a]['status'] == 'done' and ra['suggestions'][0]['id'] == 'm-1' and 'Disney' in ra['suggestions'][0]['add']
    rb = json.loads(fake.jobs[b]['files']['result.json'])
    assert fake.jobs[b]['status'] == 'done' and rb['groups'][0]['name'] == 'Never printed'


def test_tags_bad_rows(fake, helper_env):
    jid = fake.add_job('tags', {'mode': 'autotag'}, files=[('rows.json', b'[1, 2]')])
    run_helper(helper_env)
    assert fake.jobs[jid]['status'] == 'failed' and 'JSON input is not an object' in fake.jobs[jid]['error']
    jid = fake.add_job('tags', {'mode': 'shell'}, files=[('rows.json', b'{}')])
    run_helper(helper_env)
    assert fake.jobs[jid]['status'] == 'failed' and 'bad tags mode' in fake.jobs[jid]['error']


def _album(engines, n=3):
    from PIL import Image
    d = engines / 'photos' / 'SHEET'
    d.mkdir(parents=True, exist_ok=True)
    out = []
    for k in range(n):
        im = Image.new('RGB', (400, 300), 'white')
        for x in range(20, 380): im.putpixel((x, 40 + 30 * k), (0, 0, 0))
        b = io.BytesIO(); im.save(b, 'PNG')
        (d / f'p{k}.png').write_bytes(b.getvalue())
        out.append(hashlib.sha256(b.getvalue()).hexdigest())
    return out


def test_photos_new_ones_only(fake, helper_env, engines):
    shas = _album(engines)
    known = {'album': 'SHEET', 'photoIds': ['fake-p0'], 'sha256': [shas[1]], 'lastCheck': None}
    jid = fake.add_job('photos', {'album': 'SHEET'}, files=[('known.json', jbytes(known))])
    r = run_helper(helper_env, timeout=300)
    j = fake.jobs[jid]
    assert j['status'] == 'done', (j['error'], r.stderr[-2000:])
    res = json.loads(j['files']['result.json'])
    pages = [p for s in res['songs'] for p in s['pages']]
    assert [p['photoId'] for p in pages] == ['fake-p2'] and pages[0]['sha256'] == shas[2]
    assert j['files'][pages[0]['file']][:3] == b'\xff\xd8\xff'
    assert not leftovers(helper_env)


def test_photos_missing_album_and_bad_name(fake, helper_env, engines):
    _album(engines, 1)
    jid = fake.add_job('photos', {'album': 'NOPE'}, files=[('known.json', jbytes({'photoIds': [], 'sha256': []}))])
    run_helper(helper_env)
    assert fake.jobs[jid]['status'] == 'failed' and 'no album' in fake.jobs[jid]['error'].lower()
    jid = fake.add_job('photos', {'album': '../x'}, files=[('known.json', jbytes({}))])
    run_helper(helper_env)
    assert fake.jobs[jid]['status'] == 'failed' and 'bad album name' in fake.jobs[jid]['error']


def test_params_rules_new_kinds():
    with pytest.raises(helper.BadJob): helper.clean_params('simplepiano', {'params': {'settings': {'level': 500}}}, helper.DEFAULT_HOSTS)
    with pytest.raises(helper.BadJob): helper.clean_params('simplepiano', {'params': {'settings': {'rm': True}}}, helper.DEFAULT_HOSTS)
    assert helper.clean_params('simplepiano', {'params': {'settings': {'level': 20}}}, helper.DEFAULT_HOSTS)['settings'] == \
        {'level': 20, 'main': True, 'staccato': False, 'grace': False, 'marks': False}
    with pytest.raises(helper.BadJob): helper.check_inputs('midi', [])
    with pytest.raises(helper.BadJob): helper.check_inputs('chords', [{'name': 'x.json', 'key': 'k', 'size': 1, 'sha256': '0' * 64}])
    with pytest.raises(helper.BadJob): helper.check_inputs('photos', [{'name': 'known.sh', 'key': 'k', 'size': 1, 'sha256': '0' * 64}])
    for kind, bad in (('midi', 'score.musicxml'), ('photos', 'page-1.png'), ('simplepiano', 'lead.musicxml'), ('chords', 'x.json')):
        assert not helper.RESULT_NAMES[kind].fullmatch(bad)
