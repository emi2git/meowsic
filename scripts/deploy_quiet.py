#!/usr/bin/env python3
"""Is the live app quiet enough to deploy? (scripts/deploy runs this before it changes anything users would see.)

  deploy_quiet.py <data folder> [--url https://localhost:5180] [--cacert CA] [--self IP ...] [--dry-run]
      exit 0 = quiet, 1 = not now (the reasons on stderr), 2 = could not check (fail closed: no deploy)
      --dry-run: only report (one line on stdout: "quiet" or "not quiet: ..." or "cannot check: ..."), exit 0

A deploy is held back while someone could lose work or get an app reload in their face:
  1. an edit session is active on any item (Edit notes open, a heartbeat in the last 2 min) — any client at all;
  2. a user device made a request in the last 5 minutes (QUIET_S), background polls aside (BACKGROUND);
  3. a user device made an API write (POST / PUT / PATCH / DELETE /api/…) in the last 2 minutes (WRITE_S).
User devices = every client except this Mac. This Mac (self_addresses) = loopback (127.0.0.0/8, ::1: agents,
scripts, curl, the deploy's own health checks), its non-tailnet interface addresses (ifconfig: the LAN IP), the
tailnet IPs of the node the Meowsic server listens on (`tailscale --socket=<Tailscale-Meowsic> ip`, meowsic-mac)
and the allowlist (--self, env MEOWSIC_SELF_IPS: comma / space separated). Other tailnet addresses on the Mac's
interfaces (e.g. Tailscale.app's own node, emis-macbook-air) are NOT this Mac: a browser on it reaches the app over
the tailnet like any device. Requests over Tailscale (tailscale serve → localhost) carry the device's own 100.x
address (proxy headers), so they count.
Source, first that works:
  1. the live server (--url): GET /api/deploy/quiet (livestate.py) = its active edit sessions and, per client, the
     last request / API write since it started. No file is read, so it works from launchd, which macOS privacy
     (TCC) keeps out of ~/Documents. A server up for less than 5 minutes knows too little: "not now".
  2. files (a server without that route, or none answering): the access lines of <data>/work/server.log (uvicorn,
     local time) and the sessions in <data>/meowsic.db (read-only: mode=ro, else PRAGMA query_only).
Any error = fail closed: one line, no traceback, no deploy.
"""
import argparse
import ipaddress
import json
import ssl
import urllib.error
import urllib.request
import os
import re
import subprocess
import sqlite3
import sys
import time
from datetime import datetime
from pathlib import Path

QUIET_S = 5 * 60
WRITE_S = 2 * 60
SESSION_TTL_MS = 120_000  # = editsafe.TTL_MS
TAIL_BYTES = 4 << 20  # the last 4 MB of the log is plenty for 5 minutes
LINE = re.compile(r'^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d),\d+ \S+ uvicorn\.access (\[?[0-9a-fA-F.:]+?\]?):\d+ - "(\w+) (\S+)')
# requests an open app makes by itself, not a person doing something
BACKGROUND = re.compile(r'^(/api/health|/api/jobs|/sw\.js|/api/items/[^/]+/editsession(/end)?)(\?|$)')
WRITES = {'POST', 'PUT', 'PATCH', 'DELETE'}
TS_SOCKET = Path.home() / 'Library/Application Support/Tailscale-Meowsic/tailscaled.sock'  # the Meowsic node's tailscaled
TAILNET = (ipaddress.ip_network('100.64.0.0/10'), ipaddress.ip_network('fd7a:115c:a1e0::/48'))


CA_PLACES = (Path.home() / 'Library/Application Support/Meowsic/meowsic-ca.pem',  # livestate.mirror_ca: launchd can read it
             Path.home() / 'Documents/Meowsic/certs/meowsic-ca.pem')


def find_ca():
    """The Meowsic CA: $MEOWSIC_CA, else the copy outside ~/Documents, else the original (None: none readable)."""
    for p in [os.environ.get('MEOWSIC_CA') or '', *CA_PLACES]:
        if not p: continue
        try:
            if Path(p).read_bytes(): return str(p)
        except OSError:
            continue
    return None


class NoRoute(Exception):
    """The server has no /api/deploy/quiet (older code) or does not answer: use the files."""


class CheckError(Exception):
    """The check itself failed: refuse to deploy (fail closed)."""


def _addr(s):
    try: return ipaddress.ip_address(s.strip().strip('[]').split('%')[0])
    except ValueError: return None


def _run(cmd):
    try: return subprocess.run(cmd, capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError): return ''


def self_addresses(ifconfig=None, meowsic_ts=None, allow=()):
    """This Mac's own addresses: interface addresses outside the tailnet ranges, the Meowsic node's tailnet IPs
    (only those: the Mac may carry another node's 100.x too) and the allowlist. ifconfig / meowsic_ts = the text of
    `ifconfig` / `tailscale --socket=… ip` (None = run them)."""
    if ifconfig is None: ifconfig = _run(['/sbin/ifconfig'])
    if meowsic_ts is None:
        meowsic_ts = _run(['tailscale', f'--socket={TS_SOCKET}', 'ip']) if TS_SOCKET.exists() else ''
    own = set()
    for m in re.finditer(r'^\s*inet6?\s+(\S+)', ifconfig, re.M):
        a = _addr(m.group(1))
        if a and not any(a in n for n in TAILNET): own.add(str(a))
    for ln in meowsic_ts.split():
        a = _addr(ln)
        if a: own.add(str(a))
    for x in allow:
        for y in re.split(r'[,\s]+', x or ''):
            a = _addr(y) if y else None
            if a: own.add(str(a))
    return own


def is_local(ip, own):
    a = _addr(ip)
    if a is None: return False
    if a.version == 6 and a.ipv4_mapped: a = a.ipv4_mapped
    return a.is_loopback or str(a) in own


def activity(log, own, now):
    """(seconds since the last user-device request, seconds since its last API write, the client) or None."""
    if not log.exists(): return None, None, None
    with open(log, 'rb') as f:
        f.seek(0, 2); f.seek(max(0, f.tell() - TAIL_BYTES))
        lines = f.read().decode('utf-8', 'replace').splitlines()
    last_req = last_write = who = None
    for ln in lines:
        m = LINE.match(ln)
        if not m: continue
        ts, ip, method, path = m.groups()
        if is_local(ip, own): continue
        try: t = datetime.strptime(ts, '%Y-%m-%d %H:%M:%S').timestamp()
        except ValueError: continue
        if method in WRITES and path.startswith('/api/'): last_write = t
        if not BACKGROUND.match(path): last_req, who = t, ip.strip('[]')
    age = lambda t: None if t is None else now - t
    return age(last_req), age(last_write), who


def _open(db):
    """Read-only: mode=ro first. That fails ("unable to open database file") when the WAL's -shm can't be made or
    mapped read-only; then a normal connection with PRAGMA query_only (it can't write either)."""
    try:
        c = sqlite3.connect(f'file:{db}?mode=ro', uri=True, timeout=5)
        c.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchall()
        return c
    except sqlite3.Error:
        pass
    c = sqlite3.connect(str(db), timeout=5)
    c.execute('PRAGMA query_only = ON')
    return c


def sessions(db, now):
    if not db.exists(): return []
    try:
        c = _open(db)
    except sqlite3.Error as e:
        raise CheckError(f'cannot read {db.name} for edit sessions ({e})') from None
    try:
        if not c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='edit_session'").fetchone():
            return []  # an old DB without the table
        return c.execute('SELECT item_id, beat_at FROM edit_session WHERE beat_at > ?', (int(now * 1000) - SESSION_TTL_MS,)).fetchall()
    except sqlite3.Error as e:
        raise CheckError(f'cannot read edit sessions from {db.name} ({e})') from None
    finally:
        c.close()


def fetch_state(url, cacert=None, timeout=8):
    """GET <url>/api/deploy/quiet -> dict. NoRoute when the server lacks it (404) or does not answer at all;
    CheckError for anything else (a bad answer must not look quiet)."""
    ctx = ssl.create_default_context(cafile=cacert) if url.startswith('https') else None
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=ctx))
    try:
        with opener.open(url.rstrip('/') + '/api/deploy/quiet', timeout=timeout) as r:
            d = json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        if e.code in (404, 405): raise NoRoute(f'the server has no /api/deploy/quiet (HTTP {e.code})') from None
        raise CheckError(f'/api/deploy/quiet answered HTTP {e.code}') from None
    except urllib.error.URLError as e:
        if isinstance(e.reason, ssl.SSLError): raise CheckError(f'HTTPS check failed ({e.reason})') from None
        raise NoRoute(f'the server does not answer ({e.reason})') from None
    except (OSError, ValueError) as e:
        raise CheckError(f'/api/deploy/quiet: {type(e).__name__}: {e}') from None
    if not isinstance(d, dict) or not all(k in d for k in ('now', 'startedAt', 'sessions', 'clients')):
        raise CheckError('/api/deploy/quiet: unexpected answer')
    return d


def from_server(d, own):
    """(sessions [(item, beat)], uptime s, request age, write age, who) from the server's answer."""
    now = float(d['now'])
    s = [(x['itemId'], x['beatAt']) for x in d['sessions']]
    last_req = last_write = who = None
    for cl in d['clients']:
        if is_local(cl['ip'], own): continue
        if cl.get('lastRequest') and (last_req is None or cl['lastRequest'] > last_req): last_req, who = cl['lastRequest'], cl['ip']
        if cl.get('lastWrite') and (last_write is None or cl['lastWrite'] > last_write): last_write = cl['lastWrite']
    age = lambda t: None if t is None else max(0.0, now - t)
    return s, now - float(d['startedAt']), age(last_req), age(last_write), who


def check(data, own=(), now=None, url=None, cacert=None, info=None):
    """[] when quiet, else the reasons. info (a dict) gets 'source': 'server' | 'files' (+ 'fallback': why)."""
    now = time.time() if now is None else now
    data = Path(data)
    why = []
    d = None
    if url:
        try: d = fetch_state(url, cacert)
        except NoRoute as e:
            if info is not None: info['fallback'] = str(e)
    if d is not None:
        if info is not None: info['source'] = 'server'
        s, up, req, wr, who = from_server(d, set(own))
        if up < QUIET_S:
            why.append(f'the server started {int(up)} s ago, too short to know who is using it: wait {int(QUIET_S - up) + 1} s more')
    else:
        if info is not None: info['source'] = 'files'
        s = sessions(data / 'meowsic.db', now)
        req, wr, who = activity(data / 'work' / 'server.log', set(own), now)
    if s: why.insert(0, f'{len(s)} edit session(s) active (Edit notes open on {", ".join(sorted({r[0] for r in s}))}): wait until it is closed')
    if req is not None and req < QUIET_S:
        why.append(f'a user device ({who}) was active {int(req)} s ago: wait {int(QUIET_S - req) + 1} s more (5 quiet minutes)')
    if wr is not None and wr < WRITE_S:
        why.append(f'a user device saved something {int(wr)} s ago: wait {int(WRITE_S - wr) + 1} s more (2 minutes after the last write)')
    return why


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('data')
    ap.add_argument('--self', dest='own', nargs='*', default=[], help="more of this Mac's own addresses (allowlist; also env MEOWSIC_SELF_IPS)")
    ap.add_argument('--dry-run', action='store_true', help='only report, always exit 0')
    ap.add_argument('--url', default=None, help='the live server (e.g. https://localhost:5180): ask it first')
    ap.add_argument('--cacert', default=None, help='CA for --url (default: find_ca())')
    a = ap.parse_args(argv)
    info = {}
    try:
        own = self_addresses(allow=[*a.own, os.environ.get('MEOWSIC_SELF_IPS', '')])
        why = check(a.data, own, url=a.url, cacert=a.cacert or (find_ca() if a.url else None), info=info)
    except Exception as e:  # fail closed, one line, no traceback
        msg = str(e) if isinstance(e, CheckError) else f'{type(e).__name__}: {e}'
        if a.dry_run: print(f'cannot check (a real deploy would refuse): {msg}'); return 0
        print(f'deploy_quiet: cannot check, refusing to deploy: {msg}', file=sys.stderr); return 2
    src = f" (via {info.get('source', '?')}{'; ' + info['fallback'] if info.get('fallback') else ''})"
    if a.dry_run:
        print(('quiet' if not why else 'not quiet: ' + '; '.join(why)) + src); return 0
    for w in why: print(w + src, file=sys.stderr)
    if not why: print('quiet' + src)
    return 1 if why else 0


if __name__ == '__main__':
    sys.exit(main())
