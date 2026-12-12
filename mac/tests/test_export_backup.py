"""The exporter on a library made by the real server (scripts/dev-server's meowsic_dev, temp data, synthetic songs),
then the nightly backup of a fake Worker loaded with that export, and the restore (SQLite; local D1 when wrangler is here)."""
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import urllib.request
import uuid
from pathlib import Path

import pytest

import backup_cloud
import cloud_schema as cs
import export_to_cloud as ex
from common import Fatal, LIVE_DATA
from conftest import MAC, PY, REPO
from test_helper import TINY, png_bytes


def _post(url, body=None, files=None, fields=None):
    if files is not None:
        b = uuid.uuid4().hex
        parts = []
        for k, v in (fields or {}).items():
            parts.append(f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
        for name, data, ctype in files:
            parts.append(f'--{b}\r\nContent-Disposition: form-data; name="files"; filename="{name}"\r\nContent-Type: {ctype}\r\n\r\n'.encode() + data + b'\r\n')
        data, ctype = b''.join(parts) + f'--{b}--\r\n'.encode(), f'multipart/form-data; boundary={b}'
    else:
        data, ctype = json.dumps(body).encode(), 'application/json'
    req = urllib.request.Request(url, data=data, method='POST', headers={'Content-Type': ctype})
    with urllib.request.urlopen(req, timeout=60) as r: return json.loads(r.read())


@pytest.fixture(scope='module')
def library(tmp_path_factory):
    """A dev-server library with a chord chart, a score (+ a version), a 2-page sheet and one item in the Trash."""
    import sys
    sys.path.insert(0, str(REPO / 'scripts'))
    import meowsic_dev as dev
    data = tmp_path_factory.mktemp('lib') / 'Meowsic'
    data.mkdir()
    srv = dev.server(data)
    try:
        assert dev.wait_up(srv.url + 'api/health'), 'dev server did not start'
        api = srv.url + 'api/'
        _post(api + 'items', {'kind': 'chords', 'title': "Synthetic 'quote' song", 'text': '[C]la [G]la', 'source': 'pasted', 'tags': ['Test']})
        m = _post(api + 'items', {'kind': 'score', 'title': 'Synthetic score', 'musicxmlText': TINY.decode(), 'tags': ['Test']})
        _post(api + 'items', {'fromItemId': m['id'], 'musicxmlText': TINY.decode(), 'version': 'lead'})
        page = png_bytes()
        s = _post(api + 'sheets', files=[('a.png', page, 'image/png'), ('b.png', page + b'\x00', 'image/png')], fields={'title': 'Synthetic sheet'})
        t = _post(api + 'items', {'kind': 'chords', 'title': 'Trashed', 'text': '[D]x', 'source': 'pasted'})
        _post(api + 'items/trash', {'ids': [t['id']]})
        assert len(s['item']['pageFiles']) == 2
    finally:
        srv.stop()
    copy = data.parent / 'copy'
    shutil.copytree(data, copy)  # the exporter reads a COPY, like the user's cutover step
    return copy


def test_refuses_the_live_library(tmp_path):
    with pytest.raises(Fatal): ex.export(LIVE_DATA, tmp_path / 'o')
    with pytest.raises(Fatal): ex.export(LIVE_DATA / 'items', tmp_path / 'o')
    link = tmp_path / 'link'
    link.symlink_to(LIVE_DATA)
    with pytest.raises(Fatal): ex.export(link, tmp_path / 'o')
    r = subprocess.run([str(PY), str(MAC / 'export_to_cloud.py'), 'export', '--data', str(LIVE_DATA), '--out', str(tmp_path / 'o')],
                       capture_output=True, text=True)
    assert r.returncode == 2 and 'live library' in r.stderr


def test_export(library, tmp_path):
    out = tmp_path / 'export'
    r = subprocess.run([str(PY), str(MAC / 'export_to_cloud.py'), 'export', '--data', str(library), '--out', str(out)],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    rep = json.loads((out / 'report.json').read_text())
    assert rep['verify'] == {'ok': True, 'mismatch': [], 'foreignKeyErrors': 0, 'rerunSafe': True}
    assert rep['tables']['item']['rows'] == 5 and rep['tables']['sheet_page']['rows'] == 2 and rep['tables']['chord_chart']['rows'] == 2
    assert 'edit_session' not in rep['tables'] and not rep['files']['missing'] and not rep['oversize']
    man = json.loads((out / 'r2-manifest.json').read_text())
    keys = {m['key'] for m in man}
    assert sum(k.endswith('.png') for k in keys) == 2 and sum(k.endswith('.musicxml') for k in keys) == 2
    assert all(k.startswith('items/') and '/.history/' not in k for k in keys)
    for m in man:
        assert hashlib.sha256((library / m['path']).read_bytes()).hexdigest() == m['sha256']
    sql = (out / 'd1' / 'data-001.sql').read_text()
    assert 'BEGIN' not in sql and "'Synthetic ''quote'' song'" in sql
    assert json.loads((out / 'd1' / 'tables' / 'item.json').read_text())[0]['id']
    # dry run: prints one wrangler command per file, runs nothing
    d = subprocess.run([str(PY), str(MAC / 'export_to_cloud.py'), 'upload', '--out', str(out), '--bucket', 'meowsic-files'],
                       capture_output=True, text=True, env={**os.environ, 'WRANGLER': '/nonexistent/wrangler'})
    assert d.returncode == 0 and len(d.stdout.strip().splitlines()) == len(man)
    assert all(' r2 object put ' in l and 'meowsic-files/items/' in l and l.rstrip().endswith('--local') for l in d.stdout.splitlines())
    rr = subprocess.run([str(PY), str(MAC / 'export_to_cloud.py'), 'upload', '--out', str(out), '--bucket', 'b', '--apply'],
                        capture_output=True, text=True)
    assert rr.returncode == 2  # --apply needs --local or --remote


def test_export_defaults_to_the_cloud_schema_and_stops_open_jobs(library, tmp_path):
    """No --cloud-schema: cloud/migrations/*.sql of this checkout; queued / running Mac jobs arrive as failed."""
    if not ex.default_cloud_schema(): pytest.skip('cloud/migrations is not in this checkout')
    lib = tmp_path / 'lib'
    shutil.copytree(library, lib)
    c = sqlite3.connect(lib / 'meowsic.db')
    for jid, st in (('job-q', 'queued'), ('job-r', 'running'), ('job-d', 'done')):
        c.execute("INSERT INTO job(id, kind, title, outputs, status, log, started_at) VALUES (?, 'transcribe', 'T', '[]', ?, '[]', 1)", (jid, st))
    c.commit(); c.close()
    out = tmp_path / 'o'
    r = subprocess.run([str(PY), str(MAC / 'export_to_cloud.py'), 'export', '--data', str(lib), '--out', str(out)], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    rep = json.loads((out / 'report.json').read_text())
    assert rep['verify']['ok'] and 'item_file' in rep['tables'] and rep['tables']['item_file']['rows'] == rep['files']['count']
    jobs = {j['id']: j for j in json.loads((out / 'd1' / 'tables' / 'job.json').read_text())}
    assert [jobs[k]['status'] for k in ('job-q', 'job-r', 'job-d')] == ['failed', 'failed', 'done']
    assert jobs['job-q']['done_at'] and 'move to the cloud' in json.loads(jobs['job-q']['log'])[-1]['msg']
    assert any('2 queued / running' in n for n in rep['notes'])
    m = ex.export(library, tmp_path / 'mac', None)  # the Mac's own schema: no item_file
    assert m['verify']['ok'] and 'item_file' not in m['tables']


def test_export_with_a_cloud_schema(library, tmp_path):
    schema = tmp_path / '0001_init.sql'  # a cloud schema without play_session and without item.legacy_ref
    text = cs.MAC_SCHEMA.read_text().replace('  legacy_ref  TEXT,', '')
    text = text.replace('CREATE TABLE IF NOT EXISTS play_session', 'CREATE TABLE IF NOT EXISTS gone_play_session')
    text = text.replace('ON play_session(', 'ON gone_play_session(')
    schema.write_text(text)  # (tables made by modules, e.g. failure / feedback, are not in it: left out and reported)
    rep = ex.export(library, tmp_path / 'o', [schema])
    assert rep['verify']['ok'] and 'play_session' not in rep['tables'] and 'legacy_ref' not in rep['tables']['item']['columns']
    assert any('play_session' in n for n in rep['notes']) and any('legacy_ref' in n for n in rep['notes'])


def load_fake(fake, out: Path, library: Path):
    """The fake Worker's D1 + R2 = the export (what the cutover makes): the real D1 schema, then the rows."""
    for f in ex.default_cloud_schema() or [out / 'd1' / 'mac-schema.sql']:
        fake.d1.executescript(Path(f).read_text())
    rep = json.loads((out / 'report.json').read_text())
    for f in rep['sqlFiles']: fake.d1.executescript((out / f).read_text())
    fake.d1.commit()
    for m in json.loads((out / 'r2-manifest.json').read_text()):
        fake.put_r2(m['key'], (library / m['path']).read_bytes())


def run_backup(env, dest, *extra):
    return subprocess.run([str(PY), str(MAC / 'backup_cloud.py'), 'backup', '--dest', str(dest), *extra], env=env, capture_output=True, text=True)


def test_backup_incremental_and_restore(fake, helper_env, library, tmp_path):
    out = tmp_path / 'export'
    assert ex.export(library, out)['verify']['ok']
    load_fake(fake, out, library)
    dest = tmp_path / 'synology'
    r = run_backup(helper_env, dest)
    assert r.returncode == 0, r.stderr
    res = json.loads(r.stdout)
    n_obj = len(fake.r2)
    assert res['r2']['objects'] == n_obj and res['r2']['downloaded'] == n_obj and res['rows'] > 5
    day = res['day']
    # second run: nothing new; then one change, one new, one gone
    assert json.loads(run_backup(helper_env, dest).stdout)['r2']['downloaded'] == 0
    k_change, k_gone = sorted(fake.r2)[:2]
    fake.put_r2(k_change, b'changed bytes')
    fake.put_r2('items/m-new/new.musicxml', TINY)
    del fake.r2[k_gone]
    r3 = json.loads(run_backup(helper_env, dest).stdout)
    assert r3['r2'] == {'objects': n_obj, 'downloaded': 2, 'bytes': len(b'changed bytes') + len(TINY), 'deleted': 1}
    assert (dest / 'r2' / 'objects' / k_change).read_bytes() == b'changed bytes'
    assert (dest / 'r2' / 'deleted' / day / k_gone).is_file() and not (dest / 'r2' / 'objects' / k_gone).exists()
    # verify + a corrupted file is caught
    v = subprocess.run([str(PY), str(MAC / 'backup_cloud.py'), 'verify', '--dest', str(dest)], env=helper_env, capture_output=True, text=True)
    assert v.returncode == 0, v.stdout
    (dest / 'r2' / 'objects' / k_change).write_bytes(b'rot')
    v = subprocess.run([str(PY), str(MAC / 'backup_cloud.py'), 'verify', '--dest', str(dest)], env=helper_env, capture_output=True, text=True)
    assert v.returncode == 1 and k_change in v.stdout
    # restore into a fresh SQLite: every table matches the Mac library row for row
    db = tmp_path / 'restored.db'
    rr = subprocess.run([str(PY), str(MAC / 'backup_cloud.py'), 'restore', '--dest', str(dest), '--sqlite', str(db)],
                        env=helper_env, capture_output=True, text=True)
    assert rr.returncode == 0, rr.stdout + rr.stderr
    src = sqlite3.connect(library / 'meowsic.db')
    got = sqlite3.connect(db)
    rep = json.loads((out / 'report.json').read_text())
    for t, info in rep['tables'].items():
        assert cs.table_digest(got, t, info['columns']) == (info['rows'], info['digest']), t
    assert got.execute('PRAGMA foreign_key_check').fetchall() == []
    src.close(); got.close()


def test_backup_keeps_n_dumps_and_fails_loudly(fake, helper_env, tmp_path):
    fake.d1.executescript('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t(v) VALUES (\'a\');')
    dest = tmp_path / 'b'
    for day in ('2026-01-01', '2026-01-02', '2026-01-03'):
        (dest / 'd1' / day).mkdir(parents=True)
        (dest / 'd1' / day / 'manifest.json').write_text('{}')
    r = run_backup(helper_env, dest, '--keep', '2')
    assert r.returncode == 0, r.stderr
    days = sorted(p.name for p in (dest / 'd1').iterdir())
    assert len(days) == 2 and days[0] == '2026-01-03'
    bad = run_backup({**helper_env, 'MEOWSIC_BACKUP_TOKEN': 'nope'}, dest)
    assert bad.returncode == 1 and 'HTTP 401' in (Path(os.environ['MEOWSIC_MAC_LOG_DIR']) / 'backup.log').read_text()
    with pytest.raises(Fatal): backup_cloud.dest_dir(str(LIVE_DATA / 'backup'))


def wrangler():
    w = os.environ.get('WRANGLER')
    if w and Path(w).exists(): return w
    for p in sorted(Path.home().glob('.npm/_npx/*/node_modules/wrangler/package.json')):
        if json.loads(p.read_text())['version'].startswith('4.'):
            return str(p.parent.parent / '.bin' / 'wrangler')
    return None


@pytest.mark.skipif(not wrangler(), reason='wrangler 4 is not on this Mac (npx cache)')
def test_restore_into_local_d1(fake, helper_env, library, tmp_path):
    out = tmp_path / 'export'
    ex.export(library, out)
    load_fake(fake, out, library)
    dest = tmp_path / 'b'
    assert run_backup(helper_env, dest).returncode == 0
    cfg = tmp_path / 'wrangler.toml'
    cfg.write_text('name = "meowsic-restore-test"\ncompatibility_date = "2026-01-01"\n'
                   '[[d1_databases]]\nbinding = "DB"\ndatabase_name = "meowsic-restore"\ndatabase_id = "00000000-0000-0000-0000-000000000000"\n')
    r = subprocess.run([str(PY), str(MAC / 'backup_cloud.py'), 'restore', '--dest', str(dest), '--d1-local', 'meowsic-restore',
                        '--config', str(cfg), '--persist-to', str(tmp_path / 'state')],
                       env={**helper_env, 'WRANGLER': wrangler()}, capture_output=True, text=True, timeout=600)
    assert r.returncode == 0, r.stdout[-2000:] + r.stderr[-2000:]
    res = json.loads(r.stdout)
    rep = json.loads((out / 'report.json').read_text())
    assert res['ok'] and all(res['restored'][t] == info['rows'] for t, info in rep['tables'].items())


@pytest.mark.skipif(not wrangler(), reason='wrangler 4 is not on this Mac (npx cache)')
def test_upload_apply_into_local_r2(library, tmp_path):
    out = tmp_path / 'export'
    ex.export(library, out)
    cfg = tmp_path / 'wrangler.toml'
    cfg.write_text('name = "t"\ncompatibility_date = "2026-01-01"\n[[r2_buckets]]\nbinding = "FILES"\nbucket_name = "meowsic-files"\n')
    env = {**os.environ, 'WRANGLER': wrangler(), 'WRANGLER_SEND_METRICS': 'false'}
    r = subprocess.run([str(PY), str(MAC / 'export_to_cloud.py'), 'upload', '--out', str(out), '--bucket', 'meowsic-files', '--data', str(library),
                        '--apply', '--local', '--config', str(cfg), '--persist-to', str(tmp_path / 'st')], env=env, capture_output=True, text=True, timeout=600)
    assert r.returncode == 0, r.stdout[-1500:] + r.stderr[-1500:]
    man = json.loads((out / 'r2-manifest.json').read_text())
    assert json.loads(r.stdout)['uploaded'] == len(man)
    m = next(x for x in man if x['key'].endswith('.png'))
    g = subprocess.run([wrangler(), 'r2', 'object', 'get', f'meowsic-files/{m["key"]}', '--pipe', '--local', '--config', str(cfg),
                        '--persist-to', str(tmp_path / 'st')], env=env, capture_output=True, timeout=120, cwd=tmp_path)
    assert hashlib.sha256(g.stdout).hexdigest() == m['sha256']


def cloud_migration(tmp_path):
    """M-CF's D1 schema: $MEOWSIC_CLOUD_SCHEMA, else origin/cloudflare's cloud/migrations, else the meowsic-cf worktree."""
    if os.environ.get('MEOWSIC_CLOUD_SCHEMA'): return [Path(p) for p in os.environ['MEOWSIC_CLOUD_SCHEMA'].split(':')]
    r = subprocess.run(['git', '-C', str(REPO), 'ls-tree', '--name-only', 'origin/cloudflare', 'cloud/migrations/'], capture_output=True, text=True)
    if r.returncode == 0 and r.stdout.strip():
        out = []
        for n in sorted(r.stdout.split()):
            p = tmp_path / Path(n).name
            p.write_bytes(subprocess.run(['git', '-C', str(REPO), 'show', f'origin/cloudflare:{n}'], capture_output=True).stdout)
            out.append(p)
        return out
    wt = REPO.parent / 'meowsic-cf' / 'cloud' / 'migrations'
    return sorted(wt.glob('*.sql')) if wt.is_dir() else []


def test_export_into_the_cloud_d1_schema(library, tmp_path):
    mig = cloud_migration(tmp_path)
    if not mig: pytest.skip('M-CF cloud/migrations not found yet')
    rep = ex.export(library, tmp_path / 'o', mig)
    assert rep['verify']['ok'], rep['verify']
    assert rep['tables']['item']['rows'] == 5 and rep['tables']['item_file']['rows'] == rep['files']['count']
    assert {'feedback', 'failure'} <= set(rep['tables']) or not any(t in ('feedback', 'failure') for t in rep['tables'])
    man = json.loads((tmp_path / 'o' / 'r2-manifest.json').read_text())
    assert all(m['key'] == f'items/{m["item"]}/{m["name"]}' for m in man)


def test_export_is_safe_to_rerun(library, tmp_path):
    """data-000.sql empties only the tables the export fills; applying all files twice, or stopping halfway and then
    running them all, ends in exactly the export's rows (sqlite, the cloud schema + a setup admin row)."""
    out = tmp_path / 'o'
    rep = ex.export(library, out, per_file=3)
    assert rep['verify']['ok'] and rep['verify']['rerunSafe'], rep['verify']
    files = rep['sqlFiles']
    assert files[0] == 'd1/data-000.sql' and len(files) > 6
    wipe = (out / files[0]).read_text()
    assert not any(f'"{t}"' in wipe for t in ex.NEVER_WIPE) and wipe.count('DELETE FROM') == len(rep['tables'])
    assert wipe.index('"item_file"') < wipe.index('"item"')  # children first

    def load(runs):
        c = sqlite3.connect(':memory:')
        for f in ex.default_cloud_schema(): c.executescript(f.read_text())
        c.execute("INSERT INTO users(email, role, status, created_at, note) VALUES ('owner@example.com', 'admin', 'active', 0, 'owner')")
        c.execute('PRAGMA foreign_keys = ON')
        for run in runs:
            for f in run: c.executescript(f'BEGIN; {(out / f).read_text()} COMMIT;')
        return c
    want = {t: (r['rows'], r['digest']) for t, r in rep['tables'].items()}
    for runs in ([files], [files, files], [files[:5], files]):
        c = load(runs)
        assert {t: cs.table_digest(c, t, r['columns']) for t, r in rep['tables'].items()} == want
        assert c.execute("SELECT role FROM users").fetchall() == [('admin',)]
        assert not c.execute('PRAGMA foreign_key_check').fetchall()
        c.close()


def test_export_refuses_a_non_empty_out(library, tmp_path):
    out = tmp_path / 'o'
    out.mkdir(); (out / 'old.sql').write_text('x')
    with pytest.raises(Fatal, match='not empty'): ex.export(library, out)
    assert [p.name for p in out.iterdir()] == ['old.sql']


@pytest.mark.skipif(not wrangler(), reason='wrangler 4 is not on this Mac (npx cache)')
def test_rerun_into_local_d1(library, tmp_path):
    """The cutover loop on a fresh local D1 (wrangler, real migrations + the setup admin row): once, twice, and
    stopped after file 5 then the whole loop again: the same rows each time, the admin row and d1_migrations kept."""
    mig = ex.default_cloud_schema()
    out = tmp_path / 'o'
    rep = ex.export(library, out, per_file=3)
    assert len(rep['sqlFiles']) > 6
    env = {**os.environ, 'WRANGLER_SEND_METRICS': 'false', 'CI': '1'}

    def w(st, *a):
        r = subprocess.run([wrangler(), 'd1', *a, '--local', '--config', str(cfg), '--persist-to', str(st)], env=env, cwd=tmp_path,
                           capture_output=True, text=True, timeout=300)
        assert r.returncode == 0, r.stdout[-1500:] + r.stderr[-1500:]
        return r.stdout

    def counts(st):
        q = 'SELECT ' + ', '.join(f'(SELECT COUNT(*) FROM "{t}") AS "{t}"' for t in [*rep['tables'], 'users', 'd1_migrations'])
        return json.loads(w(st, 'execute', 'DB', '--json', '--command', q))[0]['results'][0]
    cfg = tmp_path / 'wrangler.toml'
    cfg.write_text('name = "meowsic-rerun-test"\ncompatibility_date = "2026-01-01"\n[[d1_databases]]\nbinding = "DB"\n'
                   'database_name = "meowsic-rerun"\ndatabase_id = "00000000-0000-0000-0000-000000000000"\n'
                   f'migrations_dir = "{mig[0].parent}"\n')
    results = []
    for runs in ([1], [1, 1], ['stop5', 1]):
        st = tmp_path / f'st{len(results)}'
        w(st, 'migrations', 'apply', 'DB')
        w(st, 'execute', 'DB', '--command', "INSERT OR IGNORE INTO users(email, role, status, created_at, note) "
                                              "VALUES ('owner@example.com', 'admin', 'active', 0, 'owner')")
        for r in runs:
            for f in (rep['sqlFiles'][:5] if r == 'stop5' else rep['sqlFiles']): w(st, 'execute', 'DB', '--file', str(out / f))
        results.append(counts(st))
    want = {**{t: r['rows'] for t, r in rep['tables'].items()}, 'users': 1, 'd1_migrations': len(mig)}
    assert results == [want] * 3, results


# ---------- never pay: R2 caps (cloud/src/meter.js) ----------

def test_r2_caps_match_the_worker():
    from common import R2_CAPS
    js = (REPO / 'cloud' / 'src' / 'meter.js').read_text()
    import re
    m = re.search(r'export const CAPS = \{ bytes: (\d+) \* GB, classA: ([\d_]+), classB: ([\d_]+) \}', js)
    assert m, 'CAPS not found in meter.js'
    assert R2_CAPS == {'bytes': int(m.group(1)) * 1000 ** 3, 'classA': int(m.group(2).replace('_', '')), 'classB': int(m.group(3).replace('_', ''))}


def _upload_dry(out, library, *extra):
    return subprocess.run([str(PY), str(MAC / 'export_to_cloud.py'), 'upload', '--out', str(out), '--bucket', 'meowsic-files', '--data', str(library), *extra],
                          capture_output=True, text=True, timeout=120)


def test_exporter_prints_its_plan_and_refuses_past_the_caps(library, tmp_path):
    from common import R2_CAPS
    out = tmp_path / 'export'
    ex.export(library, out)
    man = json.loads((out / 'r2-manifest.json').read_text())
    total = sum(m['size'] for m in man)
    ok = _upload_dry(out, library)
    assert ok.returncode == 0, ok.stderr
    assert f'R2 upload plan: {len(man):,} objects' in ok.stderr and f'{len(man):,} Class A ops' in ok.stderr
    assert 'cap 7.00 GB' in ok.stderr and 'not read from the D1 meter' in ok.stderr
    assert ok.stdout.count('wrangler') == len(man)  # dry run: the commands
    # one byte over the storage cap: refused, nothing printed to run
    full = _upload_dry(out, library, '--current-bytes', str(R2_CAPS['bytes'] - total + 1))
    assert full.returncode == 2 and 'REFUSED: this would store' in full.stderr and 'job work files' in full.stderr
    assert full.stdout.strip() == ''
    exact = _upload_dry(out, library, '--current-bytes', str(R2_CAPS['bytes'] - total))
    assert exact.returncode == 0
    a = _upload_dry(out, library, '--current-class-a', str(R2_CAPS['classA'] - len(man) + 1))
    assert a.returncode == 2 and 'Class A ops this month is over' in a.stderr
    # --apply --remote without the meter is refused before anything runs
    r = _upload_dry(out, library, '--apply', '--remote')
    assert r.returncode == 2 and '--meter-d1' in r.stderr
    p = ex.upload_plan(man, {'bytes': 5, 'classA': 7, 'classB': 0})
    assert p['storedAfter'] == 5 + total and p['classAAfter'] == 7 + len(man) and p['classB'] == 0 and not p['refused']


def test_backup_refuses_near_the_class_b_budget_and_limits_its_reads(fake, helper_env, tmp_path):
    for i in range(5): fake.put_r2(f'items/s-x{i}/p{i}.png', b'page %d' % i)
    fake.d1.executescript('CREATE TABLE t (id INTEGER PRIMARY KEY);')
    dest = tmp_path / 'b'
    cap = fake.meter['caps']['classB']
    fake.meter['classB'] = int(cap * 0.9) - 4  # 5 downloads would pass 90 %
    r = run_backup(helper_env, dest)
    assert r.returncode == 0, r.stdout + r.stderr
    assert 'R2 backup plan: 5 new / changed objects; 5 downloads = 5 Class B reads' in r.stderr and 'REFUSED' in r.stderr
    assert 'Backed up D1 only' in r.stderr
    assert fake.meter['classB'] == int(cap * 0.9) - 4  # no R2 object was downloaded
    res = json.loads(r.stdout)
    assert res['r2'].get('skipped') and res['tables'] >= 1 and any((dest / 'd1').iterdir())  # the D1 tables still are
    # --max-reads: only that many now, the rest next run (incremental)
    fake.meter['classB'] = 0
    r = run_backup(helper_env, dest, '--max-reads', '2')
    assert r.returncode == 0, r.stderr
    res = json.loads(r.stdout)
    assert res['r2']['downloaded'] == 2 and res['r2']['later'] == 3 and fake.meter['classB'] == 2
    r = run_backup(helper_env, dest)
    res = json.loads(r.stdout)
    assert res['r2']['downloaded'] == 3 and 'later' not in res['r2'] and fake.meter['classB'] == 5
    assert json.loads(run_backup(helper_env, dest).stdout)['plan']['reads'] == 0
