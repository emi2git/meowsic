"""Row counts + digests of every table in two local D1 (miniflare SQLite) files, for cloud/e2e/full.mjs.

  server/.venv/bin/python cloud/e2e/d1compare.py <persist dir A> <persist dir B> [--skip t1,t2]
-> JSON {ok, tables: {name: {a: [rows, digest], b: [rows, digest]}}, mismatch: [...]}. Reads both read-only.
Each persist dir must hold exactly one D1 database (wrangler --persist-to <dir>: v3/d1/miniflare-D1DatabaseObject/*.sqlite).
"""
import json
import sqlite3
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'mac'))
import cloud_schema as cs  # noqa: E402


def db_file(persist: str) -> Path:
    fs = [p for p in Path(persist).glob('v3/d1/miniflare-D1DatabaseObject/*.sqlite') if p.name != 'metadata.sqlite']
    if len(fs) != 1: sys.exit(f'{persist}: expected one D1 database, found {len(fs)}')
    return fs[0]


def tables(c):
    return {r[0]: [x[1] for x in c.execute(f'PRAGMA table_info({cs.ident(r[0])})')]
            for r in c.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' "
                               "AND name NOT LIKE '_cf_%'")}  # d1_migrations too: a restore must keep it


def main():
    a, b = sys.argv[1], sys.argv[2]
    skip = set(sys.argv[sys.argv.index('--skip') + 1].split(',')) if '--skip' in sys.argv else set()
    ca = sqlite3.connect(f'file:{db_file(a)}?mode=ro', uri=True)
    cb = sqlite3.connect(f'file:{db_file(b)}?mode=ro', uri=True)
    ta, tb = tables(ca), tables(cb)
    out, bad = {}, []
    for t in sorted(set(ta) | set(tb)):
        if t in skip: continue
        if t not in ta or t not in tb: bad.append(t); out[t] = {'a': t in ta, 'b': t in tb}; continue
        cols = [x for x in ta[t] if x in tb[t]]
        da, db = cs.table_digest(ca, t, cols), cs.table_digest(cb, t, cols)
        out[t] = {'a': da, 'b': db}
        if da != db: bad.append(t)
    print(json.dumps({'ok': not bad, 'mismatch': bad, 'tables': out}))


if __name__ == '__main__':
    main()
