#!/usr/bin/env python3
"""Migration exporter: a COPY of a Meowsic data folder -> D1 import files + an R2 upload manifest.

  mac/export_to_cloud.py export --data <copy> --out <dir>       maps onto cloud/migrations/*.sql (the D1 schema)
                        [--cloud-schema F.sql …]  other D1 schema files    [--mac-schema]  the Mac's own tables
  mac/export_to_cloud.py upload --out <dir> --bucket <name>            dry run: prints the wrangler commands
  mac/export_to_cloud.py upload --out <dir> --bucket <name> --apply --local --config <wrangler.toml> [--env dev] [--persist-to D]
  mac/export_to_cloud.py upload --out <dir> --bucket <name> --apply --remote --meter-d1 DB --config <wrangler.toml>   (the user, at cutover only)

Never pay (cloud/SETUP.md): `upload` first prints its plan (bytes, objects, Class A ops, the resulting stored total vs
the 7 GB cap and the month's Class A vs its cap) and refuses (exit 2) when it would go past a cap. The current usage
is read from the D1 meter (`--meter-d1 <database>`, same --local / --remote / --config / --env / --persist-to), which
`--apply` then also updates (bytes + Class A of what was uploaded); without it the usage is taken from
--current-bytes / --current-class-a (default 0, said so). --remote needs --meter-d1.

Refuses ~/Documents/Meowsic itself (copy it first into a `mktemp -d` folder, mac/SETUP.md §5; the copy must not be
in use). Reads the copy read-only. Writes into --out:
  d1/data-000.sql      DELETE FROM each table the export fills (children first); never setup tables (users, r2_*, …)
  d1/data-001.sql …    INSERT per row, foreign-key order, no BEGIN/COMMIT (D1-safe): `wrangler d1 execute <db> --file …`
                       Safe to re-run: applying data-000 … data-NNN again (after a failure, or twice) gives the same rows.
  d1/tables/<t>.json   the same rows as JSON (for an import through the Worker instead)
  r2-manifest.json     [{key, path, size, sha256, contentType}] for every file to upload (path relative to --data)
  d1/mac-schema.sql    the Mac's CREATE statements of the exported tables (reference for the cloud migrations)
  report.json          counts per table + digests, left-out tables / columns, files missing / not referenced, oversize rows
After writing it loads the SQL into a fresh SQLite with the cloud schema and checks every table's rows and digest.
Queued / running jobs are exported as failed (the Mac helper would otherwise run them again in the cloud).
Schema mapping rules (and the R2 key scheme) live in mac/cloud_schema.py.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cloud_schema as cs  # noqa: E402
from common import GB, R2_CAPS, Fatal, guard_not_live, safe_key, sha256_file  # noqa: E402

FILE_COLS = {  # DB columns naming a file inside the item's folder
    'sheet_page': ['file'], 'score': ['musicxml', 'musicxml_original', 'midi', 'pdf', 'vocal_audio'],
}


def open_ro(db: Path) -> sqlite3.Connection:
    c = sqlite3.connect(f'file:{db}?mode=ro', uri=True)
    c.execute('PRAGMA query_only = 1')
    return c


DEFAULT = object()
OPEN_JOB = ('queued', 'running')


def default_cloud_schema() -> list[Path] | None:
    """cloud/migrations/*.sql of this checkout (the real D1 schema), or None when the folder is not there."""
    m = sorted((cs.REPO / 'cloud' / 'migrations').glob('*.sql'))
    return m or None


def stop_open_jobs(cols, rows):
    """Queued / running Mac jobs become failed: in the cloud the Mac helper would claim them and run them again."""
    if 'status' not in cols: return rows
    i = cols.index('status')
    di, li = cols.index('done_at') if 'done_at' in cols else None, cols.index('log') if 'log' in cols else None
    out = []
    for r in rows:
        r = list(r)
        if r[i] in OPEN_JOB:
            r[i] = 'failed'
            if di is not None and not r[di]: r[di] = int(time.time() * 1000)
            if li is not None:
                try: lg = json.loads(r[li] or '[]')
                except ValueError: lg = []
                lg.append({'t': int(time.time() * 1000), 'msg': 'Failed: stopped by the move to the cloud (add it again)'})
                r[li] = json.dumps(lg, ensure_ascii=False)
        out.append(tuple(r))
    return out


def export(data: Path, out: Path, cloud_schema=DEFAULT, per_file=2000) -> dict:
    """cloud_schema: the D1 schema files to map onto (default: this checkout's cloud/migrations/*.sql); None or []
    = keep the Mac's own tables and columns (mac-schema.sql)."""
    if cloud_schema is DEFAULT: cloud_schema = default_cloud_schema()
    cloud_schema = [Path(x) for x in cloud_schema] if cloud_schema else None
    data = guard_not_live(data, 'data folder')
    out = guard_not_live(out, 'output folder')
    db = data / 'meowsic.db'
    if not db.is_file(): raise Fatal(f'{db} not found')
    if out.exists() and any(out.iterdir()): raise Fatal(f'{out} is not empty')
    out.mkdir(parents=True, exist_ok=True)
    c = open_ro(db)
    try:
        if c.execute('PRAGMA integrity_check').fetchone()[0] != 'ok': raise Fatal('the copy fails PRAGMA integrity_check')
        tables, notes = cs.plan(c, cloud_schema)
        report = {'tables': {}, 'notes': notes, 'oversize': [], 'files': {}}
        stmts = []
        (out / 'd1' / 'tables').mkdir(parents=True)
        for t, ct, cols in tables:
            mc = [m for m, _ in cols]
            rows = c.execute(f'SELECT {",".join(cs.ident(x) for x in mc)} FROM {cs.ident(t)} ORDER BY rowid').fetchall()
            if t == 'job':
                new = stop_open_jobs(mc, rows)
                stopped = sum(a != b for a, b in zip(rows, new))
                rows = new
                if stopped: notes.append(f'job: {stopped} queued / running job(s) exported as failed (the Mac helper starts fresh)')
            for r in rows:
                s = cs.insert_sql(ct, [x for _, x in cols], r)
                if len(s.encode()) > cs.D1_STATEMENT_MAX:
                    report['oversize'].append({'table': t, 'bytes': len(s.encode()),
                                               'key': str(r[0])[:40]})
                stmts.append(s)
            (out / 'd1' / 'tables' / f'{ct}.json').write_text(json.dumps([dict(zip([x for _, x in cols], r)) for r in rows], ensure_ascii=False))
            n, dig = cs.rows_digest(rows)
            report['tables'][ct] = {'from': t, 'rows': n, 'digest': dig, 'columns': [x for _, x in cols]}
        manifest, frep = r2_manifest(c, data)
        report['files'] = frep
        cloud_cols = cs.schema_columns(cloud_schema) if cloud_schema else {}
        if 'item_file' in cloud_cols:  # cloud only: one row per R2 file
            cols = ['item_id', 'name', 'key', 'size', 'type', 'sha256', 'updated_at']
            rows = [(m['item'], m['name'], m['key'], m['size'], m['contentType'], m['sha256'], m['mtime']) for m in manifest]
            stmts += [cs.insert_sql('item_file', cols, r) for r in rows]
            import hashlib
            report['tables']['item_file'] = {'from': 'items/ files', 'rows': len(rows), 'columns': cols,
                                             'digest': hashlib.sha256('\n'.join(sorted(repr(r) for r in rows)).encode()).hexdigest()}
        wiped = [t for t in report['tables'] if t in NEVER_WIPE]
        if wiped: raise Fatal(f'the export would write setup tables {wiped}: refusing (data-000.sql would clear them)')
        files = [write_wipe(out / 'd1', list(report['tables'])), *cs.write_sql_files(out / 'd1', 'data', stmts, per_file)]
        # the Mac's own CREATE statements of the exported tables (some tables are made by modules, not schema.sql):
        # the schema the verify step loads when no cloud schema is given, and a reference for the cloud migrations
        names = {t for t, _, _ in tables}
        ddl = [r[1].rstrip(';') + ';' for r in c.execute("SELECT type, sql, tbl_name FROM sqlite_master WHERE sql IS NOT NULL "
                                                          "AND name NOT LIKE 'sqlite_%' ORDER BY type DESC, rowid") if r[2] in names]
        (out / 'd1' / 'mac-schema.sql').write_text('\n'.join(ddl) + '\n', encoding='utf-8')
        report['sqlFiles'] = [str(p.relative_to(out)) for p in files]
    finally:
        c.close()
    (out / 'r2-manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=0))
    report['verify'] = verify(out, report, cloud_schema)
    (out / 'report.json').write_text(json.dumps(report, ensure_ascii=False, indent=1))
    return report


# tables made at setup or by the Worker itself: data-000.sql never clears them (the export never writes them)
NEVER_WIPE = {'d1_migrations', 'users', 'devices', 'visits', 'access_requests', 'rate', 'email_log', 'cloud_meta',
              'r2_usage', 'r2_stored', 'r2_gone', 'job_input', 'job_output', 'edit_draft', '_cf_KV', '_cf_METADATA'}


def write_wipe(d1: Path, tables: list[str]) -> Path:
    """data-000.sql: empty exactly the tables the export fills, children first (reverse insert order), so running
    data-000 … data-NNN again (after a failure halfway, or twice) always ends in the same rows."""
    p = d1 / 'data-000.sql'
    p.write_text('\n'.join(['PRAGMA defer_foreign_keys = true;', *(f'DELETE FROM {cs.ident(t)};' for t in reversed(tables))]) + '\n',
                 encoding='utf-8')
    return p


def r2_manifest(c, data: Path):
    """Every file in each item's folder (not .history / dotfiles), with key, size, sha256; plus what is missing."""
    items = data / 'items'
    folders = {r[0]: r[1] for r in c.execute("SELECT id, folder FROM item WHERE folder IS NOT NULL AND folder != ''")}
    manifest, missing, bad = [], [], []
    for iid, folder in sorted(folders.items()):
        d = items / folder
        try:
            safe_key(cs.r2_key(iid, 'x'))
            if d.resolve().parent != items.resolve() and d.resolve().parent != (items / 'Books').resolve(): raise ValueError(folder)
        except ValueError: bad.append(iid); continue
        if not d.is_dir(): missing.append({'item': iid, 'what': 'folder'}); continue
        for f in sorted(d.iterdir()):
            if f.name.startswith('.') or not f.is_file() or f.is_symlink(): continue
            try: safe_key(cs.r2_key(iid, f.name))
            except ValueError: bad.append(f'{iid}: a file name'); continue
            manifest.append({'key': cs.r2_key(iid, f.name), 'name': f.name, 'path': str(f.relative_to(data)), 'size': f.stat().st_size, 'mtime': int(f.stat().st_mtime * 1000),
                             'sha256': sha256_file(f), 'contentType': cs.content_type(f.name), 'item': iid})
    have = {m['path'] for m in manifest}
    for t, cols in FILE_COLS.items():
        for col in cols:
            for iid, name in c.execute(f'SELECT item_id, {col} FROM {t} WHERE {col} IS NOT NULL AND {col} != ""'):
                if iid in folders and f'items/{folders[iid]}/{name}' not in have:
                    missing.append({'item': iid, 'what': f'{t}.{col}'})
    used = {f for f in folders.values()}
    stray = sorted(p.name for p in items.iterdir() if p.is_dir() and not p.name.startswith('.') and p.name != 'Books' and p.name not in used) if items.is_dir() else []
    if (items / 'Books').is_dir():
        stray += sorted(f'Books/{p.name}' for p in (items / 'Books').iterdir() if p.is_dir() and f'Books/{p.name}' not in used)
    return manifest, {'count': len(manifest), 'bytes': sum(m['size'] for m in manifest), 'missing': missing,
                      'badFolders': bad, 'notInDb': stray}


def verify(out: Path, report: dict, cloud_schema=None) -> dict:
    """Load the cloud schema + the SQL files into a fresh SQLite; every table must match rows + digest."""
    c = sqlite3.connect(':memory:')
    try:
        for f in (cloud_schema or [out / 'd1' / 'mac-schema.sql']):
            c.executescript(Path(f).read_text())
        c.execute('PRAGMA foreign_keys = ON')
        bad, fk = [], []
        # once, then again after stopping halfway, then the whole loop again: each must end in exactly the export's rows
        for run in (report['sqlFiles'], report['sqlFiles'][:max(1, len(report['sqlFiles']) // 2)] + report['sqlFiles']):
            for f in run:
                c.executescript(f'BEGIN; {(out / f).read_text(encoding="utf-8")} COMMIT;')
            for t, r in report['tables'].items():
                n, dig = cs.table_digest(c, t, r['columns'])
                if (n, dig) != (r['rows'], r['digest']) and t not in bad: bad.append(t)
            fk += c.execute('PRAGMA foreign_key_check').fetchall()
        return {'ok': not bad and not fk, 'mismatch': bad, 'foreignKeyErrors': len(fk), 'rerunSafe': not bad}
    finally:
        c.close()


# ---------- R2 upload (dry run by default) ----------

def wrangler_bin() -> list[str]:
    w = os.environ.get('WRANGLER')
    return [w] if w else ['npx', '--no-install', 'wrangler']


def _d1(meter_d1, remote, local, config, persist, env):
    cmd = [*wrangler_bin(), 'd1', 'execute', meter_d1, '--remote' if remote else '--local']
    if config: cmd += ['--config', str(config)]
    if env: cmd += ['--env', env]
    if persist: cmd += ['--persist-to', str(persist)]
    return cmd


def _run_d1(base, sql, config):
    r = subprocess.run([*base, '--json', '--command', sql], capture_output=True, text=True,
                       env={**os.environ, 'WRANGLER_SEND_METRICS': 'false', 'CI': '1'}, cwd=str(Path(config).resolve().parent) if config else None)
    if r.returncode: raise Fatal(f'reading / writing the R2 meter in D1 failed: {(r.stderr or r.stdout)[-300:]}')
    return json.loads(r.stdout)[0]['results']


def current_usage(base, config) -> dict:
    """The D1 meter now (cloud/migrations/0002_r2_meter.sql): {bytes, classA, classB, month}."""
    month = time.strftime('%Y-%m', time.gmtime())
    rows = _run_d1(base, f"SELECT (SELECT bytes FROM r2_stored WHERE id=1) AS bytes, (SELECT class_a FROM r2_usage WHERE month='{month}') AS a, "
                         f"(SELECT class_b FROM r2_usage WHERE month='{month}') AS b", config)
    r = rows[0] if rows else {}
    return {'bytes': r.get('bytes') or 0, 'classA': r.get('a') or 0, 'classB': r.get('b') or 0, 'month': month}


def upload_plan(manifest, cur: dict) -> dict:
    """What an upload will use: one PutObject (Class A) per object; no reads."""
    nbytes, n = sum(m['size'] for m in manifest), len(manifest)
    p = {'objects': n, 'bytes': nbytes, 'classA': n, 'classB': 0, 'storedBefore': cur['bytes'], 'storedAfter': cur['bytes'] + nbytes,
         'classABefore': cur['classA'], 'classAAfter': cur['classA'] + n, 'caps': R2_CAPS, 'source': cur.get('source', 'meter'), 'refused': []}
    if p['storedAfter'] > R2_CAPS['bytes']: p['refused'].append('storage')
    if p['classAAfter'] > R2_CAPS['classA']: p['refused'].append('classA')
    return p


def print_plan(p, file=sys.stderr):
    gb = lambda b: f'{b / GB:.2f} GB'
    print(f"R2 upload plan: {p['objects']:,} objects, {gb(p['bytes'])} ({p['bytes']:,} bytes), {p['classA']:,} Class A ops (PutObject), "
          f"{p['classB']} Class B.", file=file)
    print(f"  stored: {gb(p['storedBefore'])} now -> {gb(p['storedAfter'])} after, cap {gb(p['caps']['bytes'])} (Meowsic's share; never pay)", file=file)
    print(f"  Class A this month: {p['classABefore']:,} -> {p['classAAfter']:,}, cap {p['caps']['classA']:,}", file=file)
    if p['source'] != 'meter': print(f"  (current usage {p['source']}: not read from the D1 meter)", file=file)
    if 'storage' in p['refused']:
        print(f"REFUSED: this would store {gb(p['storedAfter'])}, over the {gb(p['caps']['bytes'])} cap. Nothing uploaded.\n"
              "  Make it smaller first (in the export, not the library): leave out job work files and the Trash, old score versions\n"
              "  and history copies, or resized page images instead of the originals; or raise the cap only if Xiao Yang's share allows.", file=file)
    if 'classA' in p['refused']:
        print(f"REFUSED: {p['classAAfter']:,} Class A ops this month is over the {p['caps']['classA']:,} cap. Run it next month (or in parts).", file=file)


def upload(out: Path, bucket: str, apply=False, remote=False, local=False, config=None, persist=None, data=None, env=None,
           meter_d1=None, current_bytes=0, current_class_a=0) -> dict:
    if apply and remote == local: raise Fatal('with --apply say exactly one of --remote / --local')
    if remote and not meter_d1: raise Fatal('--remote needs --meter-d1 <database> (the R2 meter is read before and updated after the upload)')
    manifest = json.loads((out / 'r2-manifest.json').read_text())
    base = Path(data) if data else None
    if base is None:
        rep = json.loads((out / 'report.json').read_text())
        base = Path(rep.get('data', ''))
    base = guard_not_live(base, 'data folder')
    d1base = _d1(meter_d1, remote, local, config, persist, env) if meter_d1 and (remote or local) else None
    cur = current_usage(d1base, config) if d1base else {'bytes': int(current_bytes), 'classA': int(current_class_a), 'classB': 0,
                                                         'source': 'given (--current-bytes / --current-class-a)'}
    plan = upload_plan(manifest, cur)
    print_plan(plan)
    if plan['refused']:
        return {'files': len(manifest), 'uploaded': 0, 'failed': [], 'dryRun': not apply, 'refused': plan['refused'], 'plan': plan}
    done, failed, up_bytes = 0, [], 0
    for m in manifest:
        p = base / m['path']
        cmd = [*wrangler_bin(), 'r2', 'object', 'put', f'{bucket}/{m["key"]}', '--file', str(p), '--content-type', m['contentType']]
        cmd += ['--remote'] if remote else ['--local']
        if config: cmd += ['--config', str(config)]
        if env: cmd += ['--env', env]
        if persist: cmd += ['--persist-to', str(persist)]
        if not apply:
            print(' '.join(_sh(x) for x in cmd)); continue
        if not p.is_file() or p.stat().st_size != m['size'] or sha256_file(p) != m['sha256']:
            failed.append({'key': m['key'], 'why': 'file changed since the export'}); continue
        r = subprocess.run(cmd, capture_output=True, text=True, env={**os.environ, 'WRANGLER_SEND_METRICS': 'false'},
                           cwd=str(Path(config).resolve().parent) if config else None)  # wrangler's .wrangler/ cache goes there
        if r.returncode: failed.append({'key': m['key'], 'why': (r.stderr or r.stdout)[-300:]})
        else: done += 1; up_bytes += m['size']
    if apply and d1base:  # the Worker's meter did not see these uploads: add them (a failed put may still have run: count them all)
        n = len(manifest)
        month = time.strftime('%Y-%m', time.gmtime())
        _run_d1(d1base, f"INSERT INTO r2_usage(month, class_a, class_b, updated_at) VALUES ('{month}', {n}, 0, {int(time.time() * 1000)}) "
                        f"ON CONFLICT(month) DO UPDATE SET class_a = class_a + {n}", config)
        _run_d1(d1base, f"INSERT INTO r2_stored(id, bytes, objects) VALUES (1, {up_bytes}, {done}) "
                        f"ON CONFLICT(id) DO UPDATE SET bytes = bytes + {up_bytes}, objects = objects + {done}", config)
    return {'files': len(manifest), 'uploaded': done, 'failed': failed, 'dryRun': not apply, 'plan': plan}


def _sh(s: str) -> str:
    import shlex
    return shlex.quote(s)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest='cmd', required=True)
    e = sub.add_parser('export')
    e.add_argument('--data', required=True)
    e.add_argument('--out', required=True)
    e.add_argument('--cloud-schema', nargs='*', help='D1 schema files (default: cloud/migrations/*.sql of this checkout)')
    e.add_argument('--mac-schema', action='store_true', help="keep the Mac's own tables / columns (no cloud schema)")
    e.add_argument('--per-file', type=int, default=2000, help='INSERTs per data-NNN.sql (default 2000)')
    u = sub.add_parser('upload')
    u.add_argument('--out', required=True)
    u.add_argument('--bucket', required=True)
    u.add_argument('--data', help='the data copy (default: the one named in report.json)')
    u.add_argument('--apply', action='store_true', help='really run wrangler (default: print the commands)')
    u.add_argument('--remote', action='store_true')
    u.add_argument('--local', action='store_true')
    u.add_argument('--config')
    u.add_argument('--env', help='a wrangler environment of that config (e.g. dev, for a local test)')
    u.add_argument('--persist-to')
    u.add_argument('--meter-d1', help='D1 database holding the R2 meter (e.g. DB): read before, updated after (needed with --remote)')
    u.add_argument('--current-bytes', type=int, default=0, help='without --meter-d1: bytes already in R2')
    u.add_argument('--current-class-a', type=int, default=0, help='without --meter-d1: Class A ops already used this month')
    a = ap.parse_args(argv)
    try:
        if a.cmd == 'export':
            rep = export(Path(a.data), Path(a.out), None if a.mac_schema else (a.cloud_schema or DEFAULT), a.per_file)
            rp = Path(a.out) / 'report.json'
            full = json.loads(rp.read_text()); full['data'] = str(Path(a.data).resolve()); rp.write_text(json.dumps(full, ensure_ascii=False, indent=1))
            print(json.dumps({'tables': {t: r['rows'] for t, r in rep['tables'].items()}, 'files': rep['files']['count'],
                              'bytes': rep['files']['bytes'], 'missing': len(rep['files']['missing']), 'oversize': len(rep['oversize']),
                              'verify': rep['verify'], 'notes': len(rep['notes'])}, indent=1))
            return 0 if rep['verify']['ok'] else 1
        r = upload(Path(a.out), a.bucket, a.apply, a.remote, a.local, a.config, a.persist_to, a.data, a.env,
                   a.meter_d1, a.current_bytes, a.current_class_a)
        if a.apply: print(json.dumps(r, indent=1))
        if r.get('refused'): return 2
        return 0 if not r['failed'] else 1
    except Fatal as e:
        print(f'export_to_cloud: {e}', file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(main())
