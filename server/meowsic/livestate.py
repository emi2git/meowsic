"""What scripts/deploy needs from the live server, over HTTP, so the 02:00 launchd deploy never reads ~/Documents
(macOS privacy (TCC) denies launchd jobs the Documents folder: every night from 2026-11-30 the quiet check failed
with "cannot read meowsic.db (authorization denied)" and the health check could not read the CA, "server down").

Loopback only (403 for any other client):
GET  /api/deploy/quiet    -> {now, startedAt, ttlS, sessions: [{itemId, beatAt}], clients: [{ip, lastRequest, lastWrite}]}
     sessions = active edit sessions (beat in the last editsafe.TTL_MS); clients = per client address, the last
     request that is not a background poll (BACKGROUND) and the last API write, seconds since the epoch (None = none)
     since this process started. scripts/deploy_quiet.py applies the rules (who is this Mac, 5 / 2 quiet minutes).
POST /api/deploy/backup   -> {ok, file}  backups/pre-deploy-<time>.db (sqlite online backup; the clean-up prunes it)
POST /api/deploy/restart  {force?} -> {ok, restarting}  409 while a job runs (unless force). The server stops
     gracefully and re-executes itself with the same command line, so the new process keeps this one's macOS
     privacy grants, its stdout (server.log) and env: a server started from the launchd job could not read ~/Documents.

mirror_ca(cfg): copies <data>/certs/meowsic-ca.pem to ~/Library/Application Support/Meowsic/meowsic-ca.pem
(MEOWSIC_STATE_DIR overrides the folder), where launchd scripts can read it to check HTTPS.
"""
import os
import re
import shutil
import sys
import threading
import time
from pathlib import Path

from fastapi import APIRouter, Body, HTTPException, Request

from . import editsafe
from .db import now_ms

router = APIRouter(prefix='/api/deploy')
STARTED = time.time()
# requests an open app makes by itself, not a person doing something (same as scripts/deploy_quiet.py BACKGROUND)
BACKGROUND = re.compile(r'^(/api/health|/api/jobs|/sw\.js|/api/items/[^/]+/editsession(/end)?|/api/deploy/.*)(\?|$)')
WRITES = {'POST', 'PUT', 'PATCH', 'DELETE'}
CLIENTS: dict = {}  # ip -> [lastRequest, lastWrite]
MAX_CLIENTS = 500
RESTART = threading.Event()  # set: __main__ re-executes the server once uvicorn has stopped
LOOPBACK = {'127.0.0.1', '::1', 'localhost'}


def state_dir() -> Path:
    return Path(os.environ.get('MEOWSIC_STATE_DIR') or Path.home() / 'Library' / 'Application Support' / 'Meowsic')


def note(ip: str, method: str, path: str, t=None):
    if not ip: return
    t = time.time() if t is None else t
    row = CLIENTS.get(ip)
    if row is None:
        if len(CLIENTS) >= MAX_CLIENTS:  # forget the stalest
            del CLIENTS[min(CLIENTS, key=lambda k: max(x or 0 for x in CLIENTS[k]))]
        row = CLIENTS[ip] = [None, None]
    if not BACKGROUND.match(path): row[0] = t
    if method in WRITES and path.startswith('/api/'): row[1] = t


async def activity_middleware(request: Request, call_next):
    note(request.client.host if request.client else '', request.method, request.url.path)
    return await call_next(request)


def _loopback(request: Request):
    h = request.client.host if request.client else ''
    if h.startswith('::ffff:'): h = h[7:]
    if h not in LOOPBACK and not h.startswith('127.'):
        raise HTTPException(403, 'this Mac only')


@router.get('/quiet')
def quiet(request: Request):
    _loopback(request)
    c = request.app.state.connect()
    try:
        rows = c.execute('SELECT item_id, beat_at FROM edit_session WHERE beat_at > ?', (now_ms() - editsafe.TTL_MS,)).fetchall()
    finally:
        c.close()
    return {'now': time.time(), 'startedAt': STARTED, 'ttlS': editsafe.TTL_MS // 1000,
            'sessions': [{'itemId': r[0], 'beatAt': r[1]} for r in rows],
            'clients': [{'ip': ip, 'lastRequest': v[0], 'lastWrite': v[1]} for ip, v in list(CLIENTS.items())]}


@router.post('/backup')
def backup(request: Request):
    _loopback(request)
    from .backup import snapshot
    f = snapshot(request.app.state.cfg, f'pre-deploy-{time.strftime("%Y%m%d-%H%M%S")}.db')
    if not f.exists() or f.stat().st_size == 0: raise HTTPException(500, f'backup failed: {f.name}')
    return {'ok': True, 'file': str(f)}


SERVER = None  # the uvicorn.Server (__main__ sets it)


def _stop_soon(delay=0.5):
    def go():
        time.sleep(delay)  # the answer goes out first
        SERVER.should_exit = True  # uvicorn's graceful shutdown; server.run() returns and __main__ re-executes
    threading.Thread(target=go, daemon=True).start()


@router.post('/restart')
def restart(request: Request, body: dict = Body(default={})):
    _loopback(request)
    c = request.app.state.connect()
    try:
        running = c.execute("SELECT COUNT(*) FROM job WHERE status IN ('queued','running')").fetchone()[0]
    finally:
        c.close()
    if running and not (body or {}).get('force'):
        raise HTTPException(409, f'{running} job(s) running')
    if not request.app.state.restartable or SERVER is None:
        raise HTTPException(409, 'this server was not started by python -m meowsic: restart it by hand')
    RESTART.set()
    _stop_soon()
    return {'ok': True, 'restarting': True, 'pid': os.getpid()}


def reexec():
    """Called by __main__ after uvicorn returns: the same command line in this same process."""
    exe = sys.executable
    argv = [exe, *getattr(sys, 'orig_argv', [exe, '-m', 'meowsic', *sys.argv[1:]])[1:]]
    sys.stdout.flush(); sys.stderr.flush()
    os.execv(exe, argv)


def mirror_ca(cfg):
    src = Path(cfg.data) / 'certs' / 'meowsic-ca.pem'
    if not src.is_file(): return None
    d = state_dir()
    dest = d / 'meowsic-ca.pem'
    try:
        if dest.is_file() and dest.read_bytes() == src.read_bytes(): return dest
        d.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_suffix('.tmp')
        shutil.copyfile(src, tmp); os.replace(tmp, dest)
        return dest
    except OSError:
        return None
