"""Adapter between the Mac library (server/schema.sql, items/) and the cloud (D1 tables, R2 keys).

M-CF owns the D1 schema (cloud/migrations/*.sql, the exporter's default). It keeps the Mac's tables and columns
(D1 is SQLite); the rules, all in one place so they are easy to change:

- SKIP_TABLES: local-only state that is not moved (edit locks, scan caches).
- RENAME_TABLES / RENAME_COLUMNS: Mac name -> cloud name (empty today).
- With the cloud schema (default: cloud/migrations/*.sql; `--mac-schema` = none), each table is loaded into an in-memory
  SQLite and only the tables and columns the cloud has are exported; the rest is listed in the report.
- R2 keys: `items/<item id>/<file name>` (M-CF's `itemKey`), whatever the Mac folder is (`<id>`, an older
  `<id> <title>`, a book's `Books/<name>`); file names stay as they are, so the rows naming files (sheet_page.file,
  score.musicxml …) are copied unchanged. `.history/` copies, dotfiles, `work/`, `backups/`, `drafts/` are not moved.
- `item_file` (cloud only: one row per R2 file, M-CF 0001_init.sql): filled from the upload manifest when the cloud
  schema has that table.
Also the SQL writer shared by the exporter and the backup restore (D1-safe: no BEGIN / COMMIT, one INSERT per row).
"""
from __future__ import annotations

import math
import sqlite3
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
MAC_SCHEMA = REPO / 'server' / 'schema.sql'
SKIP_TABLES = {'edit_session', 'page_scan', 'organize_scan', 'sqlite_sequence'}
RENAME_TABLES: dict[str, str] = {}
RENAME_COLUMNS: dict[str, dict[str, str]] = {}  # {mac table: {mac column: cloud column}}
R2_PREFIX = 'items/'
D1_STATEMENT_MAX = 100_000  # D1: max SQL statement length (bytes)

CONTENT_TYPES = {'.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.heic': 'image/heic', '.pdf': 'application/pdf',
                 '.musicxml': 'application/vnd.recordare.musicxml+xml', '.xml': 'application/xml', '.mxl': 'application/vnd.recordare.musicxml',
                 '.mid': 'audio/midi', '.midi': 'audio/midi', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.mp3': 'audio/mpeg',
                 '.json': 'application/json', '.txt': 'text/plain; charset=utf-8'}


def content_type(name: str) -> str:
    return CONTENT_TYPES.get(Path(name).suffix.lower(), 'application/octet-stream')


def r2_key(item_id: str, name: str) -> str:
    return f'{R2_PREFIX}{item_id}/{name}'


def schema_columns(sql_files) -> dict[str, list[str]]:
    """{table: [columns]} of a schema (SQL files run into an in-memory SQLite)."""
    c = sqlite3.connect(':memory:')
    for f in sql_files:
        c.executescript(Path(f).read_text())
    t = {r[0]: [x[1] for x in c.execute(f'PRAGMA table_info("{r[0]}")')]
         for r in c.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")}
    c.close()
    return t


def fk_order(c: sqlite3.Connection, tables) -> list[str]:
    """Tables ordered so every table comes after the tables its foreign keys point to."""
    deps = {t: {r[2] for r in c.execute(f'PRAGMA foreign_key_list("{t}")') if r[2] != t and r[2] in tables} for t in tables}
    out, todo = [], sorted(tables)
    while todo:
        ready = [t for t in todo if deps[t] <= set(out)] or todo[:1]
        out += ready
        todo = [t for t in todo if t not in ready]
    return out


def plan(src: sqlite3.Connection, cloud_schema=None) -> tuple[list[tuple[str, str, list[tuple[str, str]]]], list[str]]:
    """-> ([(mac table, cloud table, [(mac col, cloud col)])] in insert order, notes about what is left out)."""
    mac = {r[0]: [x[1] for x in src.execute(f'PRAGMA table_info("{r[0]}")')]
           for r in src.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")}
    cloud = schema_columns(cloud_schema) if cloud_schema else None
    out, notes = [], []
    for t in fk_order(src, [t for t in mac if t not in SKIP_TABLES]):
        ct = RENAME_TABLES.get(t, t)
        if cloud is not None and ct not in cloud:
            notes.append(f'table {t}: not in the cloud schema, not exported'); continue
        cols = []
        for col in mac[t]:
            cc = RENAME_COLUMNS.get(t, {}).get(col, col)
            if cloud is not None and cc not in cloud[ct]:
                notes.append(f'{t}.{col}: not in the cloud schema, not exported'); continue
            cols.append((col, cc))
        out.append((t, ct, cols))
    for t in sorted(SKIP_TABLES & set(mac)):
        notes.append(f'table {t}: local-only state, not exported')
    return out, notes


def lit(v) -> str:
    """A Python value as a SQLite literal."""
    if v is None: return 'NULL'
    if isinstance(v, bool): return str(int(v))
    if isinstance(v, int): return str(v)
    if isinstance(v, float): return 'NULL' if math.isnan(v) or math.isinf(v) else repr(v)
    if isinstance(v, (bytes, bytearray, memoryview)): return "X'" + bytes(v).hex() + "'"
    s = str(v)
    if '\x00' in s: return "CAST(X'" + s.encode('utf-8').hex() + "' AS TEXT)"
    return "'" + s.replace("'", "''") + "'"


def ident(n: str) -> str:
    return '"' + n.replace('"', '""') + '"'


def insert_sql(table: str, cols: list[str], row) -> str:
    return f'INSERT INTO {ident(table)} ({",".join(ident(c) for c in cols)}) VALUES ({",".join(lit(v) for v in row)});'


def write_sql_files(out_dir: Path, prefix: str, statements, per_file=2000, head='PRAGMA defer_foreign_keys = true;') -> list[Path]:
    """Statements into <prefix>-001.sql, -002.sql … (each starts with `head`). -> the files."""
    out_dir.mkdir(parents=True, exist_ok=True)
    files, buf = [], []

    def flush():
        if not buf: return
        p = out_dir / f'{prefix}-{len(files) + 1:03d}.sql'
        p.write_text('\n'.join([head, *buf]) + '\n', encoding='utf-8')
        files.append(p); buf.clear()
    for s in statements:
        buf.append(s)
        if len(buf) >= per_file: flush()
    flush()
    return files


def rows_digest(rows) -> tuple[int, str]:
    """(rows, sha256 of the rows sorted): the same rows give the same digest wherever they were read."""
    import hashlib
    rows = sorted(repr(tuple(r)) for r in rows)
    return len(rows), hashlib.sha256('\n'.join(rows).encode()).hexdigest()


def table_digest(c: sqlite3.Connection, table: str, cols: list[str]) -> tuple[int, str]:
    """(rows, sha256 of the rows sorted) for comparing two copies of a table."""
    return rows_digest(c.execute(f'SELECT {",".join(ident(x) for x in cols)} FROM {ident(table)}'))
