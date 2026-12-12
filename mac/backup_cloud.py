#!/usr/bin/env python3
"""Nightly backup of Meowsic on Cloudflare (D1 tables + R2 files) into a folder on the Synology (or any folder).

  mac/backup_cloud.py backup  [--dest DIR] [--keep 14]      pull D1 + changed R2 objects, verify, prune old dumps
  mac/backup_cloud.py verify  [--dest DIR]                  re-check the newest dump + every R2 file against the index
  mac/backup_cloud.py restore --dest DIR [--dump DAY] --sqlite OUT.db
  mac/backup_cloud.py restore --dest DIR [--dump DAY] --d1-local <db name> --config <wrangler.toml> [--env dev] [--persist-to DIR]
      a LOCAL D1 (wrangler / miniflare) only; a restore into the real D1 is a manual step (mac/SETUP.md)

How: the Worker's backup endpoints (contract `/api/mac/backup/*`, token scope `backup`), not `wrangler d1 export`:
no Cloudflare API token lives on the Mac, only the backup token + Access service token in the Keychain.
  GET /api/mac/backup/tables                       {tables: [{name, sql, rows}], indexes?: [sql]}
  GET /api/mac/backup/table/<name>?after=&limit=   {rows: [{_rowid, …columns}], next: <rowid>|null}
  GET /api/mac/backup/r2?cursor=                   {objects: [{key, size, etag, uploaded}], cursor, truncated}
  GET /api/mac/backup/r2/<key>                     the bytes
Layout in DEST:
  d1/<YYYY-MM-DD>/tables.json, <table>.jsonl, manifest.json (sha256 per file + rows per table); the last --keep days kept.
  d1_migrations is one of the tables: a restored D1 knows which migrations it has, so `wrangler d1 migrations apply`
  afterwards applies only newer ones (without it, it would re-run 0001… and fail on an ALTER TABLE).
  r2/objects/<key>, r2/index.json (size / etag / sha256 per key); objects gone from R2 move to r2/deleted/<day>/<key>
  last-run.json; incremental: an R2 object is downloaded again only when its size or etag changed.
Settings: --dest, else env MEOWSIC_BACKUP_DIR, else "backupDir" in ~/Library/Application Support/Meowsic/mac-cloud.json.
Never pay (cloud/SETUP.md): every object download is one R2 Class B read. Before it downloads anything the backup
lists R2 (Class A, 1 per 1000 objects), reads the Worker's meter (`GET /api/mac/backup/meter`), prints its plan
(objects to download, Class B reads, the month's reads after it vs the cap) and downloads no R2 object when the
month's Class B would go past NEARLY (90 %) of Meowsic's cap: then it backs up the D1 tables only and says so. --max-reads N (default 50000) downloads at most N objects
per run (the rest the next night: the backup is incremental).
Log: ~/Library/Logs/Meowsic/backup.log (table names, counts, sizes: no row content). A failure notifies (macOS).
"""
from __future__ import annotations

import argparse
import datetime
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.parse
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cloud_schema as cs  # noqa: E402
from common import (KC_ACCESS_ID, KC_ACCESS_SECRET, KC_BACKUP_TOKEN, R2_CAPS, Client, Fatal, Lock, check_base_url, guard_not_live,  # noqa: E402
                    is_local_url, load_config, notify, safe_key, secret, setup_log, sha256_file, short)

log = setup_log('backup')
PAGE = 500
NEARLY = 0.9          # refuse when the month's Class B reads would pass 90 % of the cap
MAX_READS = 50_000    # at most this many downloads per run


def dest_dir(arg) -> Path:
    d = arg or os.environ.get('MEOWSIC_BACKUP_DIR') or load_config().get('backupDir')
    if not d: raise Fatal('no backup folder: --dest, MEOWSIC_BACKUP_DIR or "backupDir" in mac-cloud.json')
    return guard_not_live(Path(d), 'backup folder')


def client(url=None) -> Client:
    base = check_base_url(url or os.environ.get('MEOWSIC_CLOUD_URL') or load_config().get('baseUrl') or '')
    local = is_local_url(base)
    return Client(base, secret(KC_BACKUP_TOKEN, 'MEOWSIC_BACKUP_TOKEN', base),
                  secret(KC_ACCESS_ID, 'MEOWSIC_ACCESS_ID', base, required=not local),
                  secret(KC_ACCESS_SECRET, 'MEOWSIC_ACCESS_SECRET', base, required=not local), timeout=120)


def _q(s, safe=''):
    return urllib.parse.quote(s, safe=safe)


# ---------- backup ----------

def dump_d1(cl: Client, dest: Path, day: str) -> dict:
    final = dest / 'd1' / day
    tmp = dest / 'd1' / f'.{day}.partial'
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir(parents=True)
    _, meta = cl.json('GET', '/api/mac/backup/tables')
    tables = meta.get('tables') if isinstance(meta, dict) else None
    if not isinstance(tables, list): raise RuntimeError('backup/tables: unexpected answer')
    (tmp / 'tables.json').write_text(json.dumps(meta, ensure_ascii=False, indent=1))
    man = {'day': day, 'at': int(time.time() * 1000), 'tables': {}, 'files': {}}
    for t in tables:
        name = t['name']
        if not isinstance(name, str) or not name.replace('_', '').isalnum(): raise RuntimeError(f'bad table name {name!r}')
        n, after = 0, None
        with open(tmp / f'{name}.jsonl', 'w', encoding='utf-8') as f:
            while True:
                q = f'?limit={PAGE}' + (f'&after={_q(str(after))}' if after is not None else '')
                _, page = cl.json('GET', f'/api/mac/backup/table/{_q(name)}{q}')
                rows = page.get('rows') or []
                for r in rows:
                    f.write(json.dumps(r, ensure_ascii=False) + '\n')
                n += len(rows)
                nxt = page.get('next')
                if nxt is None or not rows: break
                if nxt == after: raise RuntimeError(f'{name}: paging does not move on')
                after = nxt
        if isinstance(t.get('rows'), int) and t['rows'] != n:
            raise RuntimeError(f'{name}: {n} rows pulled, the Worker counted {t["rows"]} (written meanwhile? run again)')
        man['tables'][name] = n
    for p in sorted(tmp.iterdir()):
        man['files'][p.name] = sha256_file(p)
    (tmp / 'manifest.json').write_text(json.dumps(man, indent=1))
    shutil.rmtree(final, ignore_errors=True)
    tmp.rename(final)
    log.info('d1: %d tables, %d rows -> %s', len(man['tables']), sum(man['tables'].values()), final.name)
    return man


def list_r2(cl: Client, dest: Path) -> dict:
    """The R2 listing vs the local index: {listed: [objects], todo: [objects to download], lists: Class A pages}."""
    ip = dest / 'r2' / 'index.json'
    index = json.loads(ip.read_text()) if ip.exists() else {}
    listed, todo, cursor, lists = [], [], None, 0
    while True:
        _, page = cl.json('GET', '/api/mac/backup/r2' + (f'?cursor={_q(cursor)}' if cursor else ''))
        lists += 1
        for o in page.get('objects') or []:
            key = safe_key(o['key'])
            listed.append(o)
            have = index.get(key)
            if have and have.get('size') == o.get('size') and have.get('etag') == o.get('etag') and (dest / 'r2' / 'objects' / key).is_file():
                continue
            todo.append(o)
        cursor = page.get('cursor')
        if not page.get('truncated') or not cursor: break
    return {'listed': listed, 'todo': todo, 'lists': lists}


def read_plan(meter: dict, todo: list, lists: int, max_reads: int) -> dict:
    cap = int(((meter or {}).get('caps') or {}).get('classB') or R2_CAPS['classB'])
    cap = min(cap, R2_CAPS['classB'])
    used = int((meter or {}).get('classB') or 0)
    reads = min(len(todo), max_reads)
    limit = int(cap * NEARLY)
    return {'objects': len(todo), 'reads': reads, 'later': len(todo) - reads, 'bytes': sum(int(o.get('size') or 0) for o in todo[:reads]),
            'classA': lists, 'classBUsed': used, 'classBAfter': used + reads, 'classBCap': cap, 'refuseAbove': limit,
            'refused': used + reads > limit}


def plan_text(p: dict) -> str:
    later = f", {p['later']} left for the next run (--max-reads)" if p['later'] else ''
    t = (f"R2 backup plan: {p['objects']} new / changed objects; {p['reads']} downloads = {p['reads']} Class B reads ({p['bytes']} bytes)"
         f"{later}; "
         f"{p['classA']} list call(s) = Class A. Class B this month: {p['classBUsed']:,} -> {p['classBAfter']:,} of {p['classBCap']:,} "
         f"(refused above {p['refuseAbove']:,}).")
    if p['refused']:
        t += ' REFUSED: the month\'s read budget is nearly used up (Cloudflare must never charge). No R2 file is downloaded (the D1 tables are still backed up); the files run again next month.'
    return t


def sync_r2(cl: Client, dest: Path, day: str, lst: dict, reads: int) -> dict:
    root = dest / 'r2'
    objs = root / 'objects'
    objs.mkdir(parents=True, exist_ok=True)
    ip = root / 'index.json'
    index = json.loads(ip.read_text()) if ip.exists() else {}
    seen = {safe_key(o['key']) for o in lst['listed']}
    got, nbytes = 0, 0
    for o in lst['todo'][:reads]:
        key = safe_key(o['key'])
        p = objs / key
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_name(p.name + '.partial')
        n, sha, md5 = cl.download('/api/mac/backup/r2/' + _q(key, '/'), tmp, int(o.get('size') or 0) + 1 if o.get('size') is not None else 1 << 34, timeout=600)
        if o.get('size') is not None and n != o['size']:
            tmp.unlink(missing_ok=True); raise RuntimeError(f'r2 {key}: size {n} != {o["size"]}')
        et = str(o.get('etag') or '').strip('"')
        if len(et) == 32 and all(ch in '0123456789abcdef' for ch in et) and et != md5:
            tmp.unlink(missing_ok=True); raise RuntimeError(f'r2 {key}: md5 does not match the etag')
        tmp.replace(p)
        index[key] = {'size': n, 'etag': o.get('etag'), 'uploaded': o.get('uploaded'), 'sha256': sha}
        got += 1; nbytes += n
    gone = [k for k in index if k not in seen]
    for k in gone:  # never deleted here: kept under r2/deleted/<day>/
        src = objs / k
        if src.is_file():
            to = root / 'deleted' / day / k
            to.parent.mkdir(parents=True, exist_ok=True)
            src.replace(to)
        del index[k]
    tmpi = ip.with_suffix('.tmp')
    tmpi.write_text(json.dumps(index, indent=0))
    tmpi.replace(ip)
    later = len(lst['todo']) - got
    log.info('r2: %d objects, %d new / changed (%d bytes), %d gone, %d left for the next run', len(seen), got, nbytes, len(gone), later)
    res = {'objects': len(seen), 'downloaded': got, 'bytes': nbytes, 'deleted': len(gone)}
    if later: res['later'] = later
    return res


def prune(dest: Path, keep: int) -> list[str]:
    days = sorted(p for p in (dest / 'd1').iterdir() if p.is_dir() and not p.name.startswith('.') and (p / 'manifest.json').is_file())
    old = days[:-keep] if keep > 0 else []
    for p in old: shutil.rmtree(p)
    return [p.name for p in old]


def latest_dump(dest: Path) -> Path:
    days = sorted(p for p in (dest / 'd1').iterdir() if p.is_dir() and not p.name.startswith('.') and (p / 'manifest.json').is_file()) \
        if (dest / 'd1').is_dir() else []
    if not days: raise Fatal(f'no complete D1 dump in {dest / "d1"}')
    return days[-1]


def verify(dest: Path, dump: Path | None = None) -> dict:
    dump = dump or latest_dump(dest)
    man = json.loads((dump / 'manifest.json').read_text())
    bad = [f for f, h in man['files'].items() if not (dump / f).is_file() or sha256_file(dump / f) != h]
    rows_bad = [t for t, n in man['tables'].items() if sum(1 for _ in open(dump / f'{t}.jsonl', encoding='utf-8')) != n]
    index = json.loads((dest / 'r2' / 'index.json').read_text()) if (dest / 'r2' / 'index.json').exists() else {}
    r2_bad = [k for k, v in index.items() if not (dest / 'r2' / 'objects' / k).is_file() or sha256_file(dest / 'r2' / 'objects' / k) != v['sha256']]
    return {'ok': not (bad or rows_bad or r2_bad), 'dump': dump.name, 'badFiles': bad, 'badTables': rows_bad, 'badObjects': r2_bad[:50]}


def backup(dest: Path, keep: int, url=None, max_reads=MAX_READS) -> dict:
    with Lock('.cloud-backup.lock'):
        cl = client(url)
        dest.mkdir(parents=True, exist_ok=True)
        day = datetime.date.today().isoformat()
        t0 = time.time()
        # never pay: plan the R2 reads and check them against the month's budget before anything is downloaded
        _, meter = cl.json('GET', '/api/mac/backup/meter')
        lst = list_r2(cl, dest)
        plan = read_plan(meter, lst['todo'], lst['lists'], max_reads)
        print(plan_text(plan), file=sys.stderr)
        log.info('plan: %s', json.dumps(plan))
        # near the read cap: the D1 tables are still backed up (no R2 read: rows come from D1); the R2 files wait
        d1 = dump_d1(cl, dest, day)
        if plan['refused']:
            r2 = {'skipped': True, 'reason': 'the month\'s R2 read budget is nearly used up: D1 only this run; the files are copied again next month'}
            print('Backed up D1 only: ' + r2['reason'] + '.', file=sys.stderr)
            log.warning('D1 only: %s', r2['reason'])
            notify('Meowsic cloud backup', 'Backed up the database (D1) only: the month\'s R2 read budget is nearly used up.')
        else:
            r2 = sync_r2(cl, dest, day, lst, plan['reads'])
        v = verify(dest, dest / 'd1' / day)
        if not v['ok']: raise RuntimeError(f'verify failed: {v}')
        pruned = prune(dest, keep)
        res = {'ok': True, 'day': day, 'secs': round(time.time() - t0, 1), 'rows': sum(d1['tables'].values()),
               'tables': len(d1['tables']), 'r2': r2, 'pruned': pruned, 'plan': plan}
        (dest / 'last-run.json').write_text(json.dumps(res, indent=1))
        log.info('backup ok: %s', json.dumps(res))
        return res


# ---------- restore (local only) ----------

def restore_sql(dump: Path, out: Path) -> tuple[list[Path], dict]:
    """schema.sql + data-NNN.sql (D1-safe) from a dump. -> (files in run order, {table: rows})."""
    meta = json.loads((dump / 'tables.json').read_text())
    tables = {t['name']: t for t in meta['tables']}
    schema = [t['sql'].rstrip(';') + ';' for t in meta['tables'] if t.get('sql') and not t['name'].startswith(('sqlite_', '_cf_'))]
    schema += [s.rstrip(';') + ';' for s in meta.get('indexes') or [] if s]
    out.mkdir(parents=True, exist_ok=True)
    sp = out / 'schema.sql'
    sp.write_text('\n'.join(schema) + '\n')
    mem = sqlite3.connect(':memory:')
    mem.executescript(sp.read_text())
    order = cs.fk_order(mem, [n for n in tables if not n.startswith(('sqlite_', '_cf_'))])
    cols = {t: [x[1] for x in mem.execute(f'PRAGMA table_info({cs.ident(t)})')] for t in order}
    mem.close()
    counts, stmts = {}, []
    for t in order:
        n = 0
        with open(dump / f'{t}.jsonl', encoding='utf-8') as f:
            for line in f:
                r = json.loads(line)
                cl = [c for c in cols[t] if c in r]
                stmts.append(cs.insert_sql(t, cl, [r[c] for c in cl]))
                n += 1
        counts[t] = n
    return [sp, *cs.write_sql_files(out, 'data', stmts)], counts


def restore(dest: Path, day=None, sqlite_out=None, d1_name=None, config=None, persist=None, wenv=None) -> dict:
    dump = (dest / 'd1' / day) if day else latest_dump(dest)
    with tempfile.TemporaryDirectory(prefix='meowsic-restore-') as td:
        files, counts = restore_sql(dump, Path(td))
        got = {}
        if sqlite_out:
            p = guard_not_live(Path(sqlite_out), 'restore target')
            if p.exists(): raise Fatal(f'{p} exists: restore into a new file')
            c = sqlite3.connect(p)
            try:
                for f in files:
                    sql = f.read_text(encoding='utf-8')
                    c.executescript(sql if f.name == 'schema.sql' else f'BEGIN; {sql} COMMIT;')
                got = {t: c.execute(f'SELECT COUNT(*) FROM {cs.ident(t)}').fetchone()[0] for t in counts}
            finally:
                c.close()
        elif d1_name:
            if not config: raise Fatal('--d1-local needs --config <wrangler.toml> (a local test config)')
            from export_to_cloud import wrangler_bin
            base = [*wrangler_bin(), 'd1', 'execute', d1_name, '--local', '--config', str(config)] + (['--env', wenv] if wenv else []) \
                + (['--persist-to', str(persist)] if persist else [])
            env = {**os.environ, 'WRANGLER_SEND_METRICS': 'false', 'CI': '1'}
            for f in files:
                r = subprocess.run([*base, '--file', str(f), '--yes'], capture_output=True, text=True, env=env, cwd=td)
                if r.returncode: raise RuntimeError(f'wrangler d1 execute {f.name}: {short(r.stderr or r.stdout, 400)}')
            for t in counts:
                r = subprocess.run([*base, '--json', '--command', f'SELECT COUNT(*) AS n FROM {cs.ident(t)}'], capture_output=True, text=True, env=env, cwd=td)
                if r.returncode: raise RuntimeError(f'count {t}: {short(r.stderr or r.stdout, 300)}')
                got[t] = json.loads(r.stdout)[0]['results'][0]['n']
        else:
            raise Fatal('say where to restore: --sqlite OUT.db or --d1-local NAME --config wrangler.toml')
    ok = got == counts
    res = {'ok': ok, 'dump': dump.name, 'rows': counts, 'restored': got}
    if 'd1_migrations' not in counts:  # a dump from before d1_migrations was backed up
        res['warning'] = ('this dump has no d1_migrations table: before `wrangler d1 migrations apply` on the restored D1, '
                          'create d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL) and insert one row per migration file its schema already has')
    return res


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd')
    b = sub.add_parser('backup'); b.add_argument('--dest'); b.add_argument('--keep', type=int, default=14); b.add_argument('--url')
    b.add_argument('--max-reads', type=int, default=MAX_READS, help='download at most this many R2 objects (Class B reads) this run')
    v = sub.add_parser('verify'); v.add_argument('--dest')
    r = sub.add_parser('restore'); r.add_argument('--dest'); r.add_argument('--dump'); r.add_argument('--sqlite')
    r.add_argument('--d1-local'); r.add_argument('--config'); r.add_argument('--persist-to'); r.add_argument('--env', help='wrangler environment of --config (e.g. dev)')
    a = ap.parse_args(argv)
    cmd = a.cmd or 'backup'
    try:
        if cmd == 'backup':
            res = backup(dest_dir(getattr(a, 'dest', None)), getattr(a, 'keep', 14), getattr(a, 'url', None), getattr(a, 'max_reads', MAX_READS))
        elif cmd == 'verify':
            res = verify(dest_dir(a.dest))
        else:
            res = restore(dest_dir(a.dest), a.dump, a.sqlite, a.d1_local, a.config, a.persist_to, a.env)
        print(json.dumps(res, indent=1))
        if not res.get('ok'):
            if cmd != 'restore': notify('Meowsic cloud backup', f'{cmd} found a problem: see ~/Library/Logs/Meowsic/backup.log')
            return 1
        return 0
    except Fatal as e:
        log.error('%s', e)
        if cmd == 'backup': notify('Meowsic cloud backup', f'Backup did not run: {e}')
        return 2
    except Exception as e:
        log.error('%s failed: %s', cmd, short(e, 400))
        if cmd == 'backup': notify('Meowsic cloud backup', f'Backup FAILED: {short(e, 120)}')
        return 1


if __name__ == '__main__':
    sys.exit(main())
