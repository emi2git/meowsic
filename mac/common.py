"""Shared bits for the Mac side of Meowsic on Cloudflare (stdlib only, Python 3.12).

- credentials from the macOS Keychain (`security find-generic-password`), never from files in git;
- a small HTTPS client for the `/api/mac/*` contract (Bearer token + Cloudflare Access service token);
- logging to ~/Library/Logs/Meowsic/<name>.log (rotating), a single-instance lock, macOS notifications;
- the live-library guard (nothing here may read or write ~/Documents/Meowsic).
"""
from __future__ import annotations

import fcntl
import hashlib
import json
import logging
import logging.handlers
import os
import re
import ssl
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HOME = Path.home()
REPO = Path(__file__).resolve().parents[1]
LIVE_DATA = HOME / 'Documents' / 'Meowsic'
STATE = Path(os.environ.get('MEOWSIC_STATE_DIR') or HOME / 'Library' / 'Application Support' / 'Meowsic')
LOG_DIR = Path(os.environ.get('MEOWSIC_MAC_LOG_DIR') or HOME / 'Library' / 'Logs' / 'Meowsic')
CONFIG = STATE / 'mac-cloud.json'  # optional settings (base URL, kinds, link hosts, backup folder); no secrets in it

# Keychain items (service, account). Added once by the user: see mac/SETUP.md.
KC_HELPER_TOKEN = ('meowsic-mac-helper', 'token')
KC_BACKUP_TOKEN = ('meowsic-mac-backup', 'token')
KC_ACCESS_ID = ('meowsic-cf-access', 'client-id')
KC_ACCESS_SECRET = ('meowsic-cf-access', 'client-secret')

# Cloudflare must never charge: Meowsic's share of the R2 free tier (same numbers as cloud/src/meter.js CAPS; a test
# keeps them equal). Account-wide with Emi Xiao Yang: 9 GB / 500 k / 5 M (free tier 10 GB / 1 M / 10 M).
GB = 1000 ** 3
R2_CAPS = {'bytes': 7 * GB, 'classA': 400_000, 'classB': 4_000_000}


class Fatal(Exception):
    """A setup problem: say it once and stop (no retry loop)."""


def load_config() -> dict:
    try: return json.loads(CONFIG.read_text())
    except FileNotFoundError: return {}
    except ValueError as e: raise Fatal(f'{CONFIG} is not valid JSON: {e}')


def is_local_url(url: str) -> bool:
    h = (urllib.parse.urlsplit(url).hostname or '').lower()
    return h in ('127.0.0.1', 'localhost', '::1')


def check_base_url(url: str) -> str:
    """https:// for the real Worker; plain http only for a local test server (wrangler dev / the fake)."""
    url = (url or '').strip().rstrip('/')
    u = urllib.parse.urlsplit(url)
    if not u.hostname or u.username or u.password or u.query or u.fragment:
        raise Fatal(f'bad base URL {url!r}')
    if u.scheme != 'https' and not (u.scheme == 'http' and is_local_url(url)):
        raise Fatal('the base URL must be https:// (plain http only for 127.0.0.1 / localhost tests)')
    return url


def keychain(service: str, account: str) -> str | None:
    """The password of a generic Keychain item, or None when it is missing."""
    try:
        r = subprocess.run(['/usr/bin/security', 'find-generic-password', '-s', service, '-a', account, '-w'],
                           capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.TimeoutExpired):
        return None
    v = r.stdout.strip()
    return v if r.returncode == 0 and v else None


def secret(item: tuple[str, str], env: str, base_url: str, required=True) -> str | None:
    """Keychain first. The env var `env` is accepted only for a local test server (never for the real Worker),
    so a token can never come from a file or a plist."""
    if is_local_url(base_url) and os.environ.get(env):  # a test server: its test token, never the real one
        return os.environ[env]
    v = keychain(*item)
    if not v and required:
        raise Fatal(f'Keychain item missing: service {item[0]!r} account {item[1]!r} (see mac/SETUP.md)')
    return v


def guard_not_live(p: Path, what='folder'):
    """Refuse the live library (and anything inside it, or a link to it)."""
    live = LIVE_DATA.resolve() if LIVE_DATA.exists() else LIVE_DATA
    r = Path(p).expanduser().resolve()
    if r == live or live in r.parents or r == LIVE_DATA or LIVE_DATA in r.parents:
        raise Fatal(f'refusing to use the live library ({LIVE_DATA}) as the {what}: copy it first (cp -c -R …)')
    return r


def setup_log(name: str, verbose=False) -> logging.Logger:
    """~/Library/Logs/Meowsic/<name>.log, 1 MB x 5. Callers log ids, kinds, sizes and counts only: never lyric text."""
    lg = logging.getLogger(f'meowsic.{name}')
    if lg.handlers: return lg
    lg.setLevel(logging.DEBUG if verbose else logging.INFO)
    fmt = logging.Formatter('%(asctime)s %(levelname)s [%(process)d] %(message)s')
    try:
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        h = logging.handlers.RotatingFileHandler(LOG_DIR / f'{name}.log', maxBytes=1 << 20, backupCount=5)
        h.setFormatter(fmt)
        lg.addHandler(h)
    except OSError:
        pass
    if not os.environ.get('MEOWSIC_LOG_NO_STDERR'):  # launchd sets it: the log file is enough there
        s = logging.StreamHandler()
        s.setFormatter(fmt)
        lg.addHandler(s)
    lg.propagate = False
    return lg


def short(s, n=300) -> str:
    """One line, at most n characters (for logs and error reports)."""
    s = re.sub(r'\s+', ' ', str(s or '')).strip()
    return s if len(s) <= n else s[:n - 1] + '…'


class Lock:
    """A non-blocking flock in ~/Library/Application Support/Meowsic (its own file: never the daily jobs' locks)."""

    def __init__(self, name: str):
        self.path = STATE / name
        self.f = None

    def __enter__(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.f = open(self.path, 'a+')
        try:
            fcntl.flock(self.f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            self.f.close()
            raise Fatal(f'another copy is running (lock {self.path})')
        self.f.seek(0); self.f.truncate(); self.f.write(str(os.getpid())); self.f.flush()
        return self

    def __exit__(self, *a):
        try: fcntl.flock(self.f, fcntl.LOCK_UN)
        finally: self.f.close()


def notify(title: str, msg: str):
    if os.environ.get('MEOWSIC_NO_NOTIFY'): return
    t, m = title.replace('"', "'"), short(msg, 200).replace('"', "'")
    try:
        subprocess.run(['/usr/bin/osascript', '-e', f'display notification "{m}" with title "{t}"'],
                       capture_output=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        pass


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, 'rb') as f:
        for b in iter(lambda: f.read(1 << 20), b''): h.update(b)
    return h.hexdigest()


def safe_key(key: str) -> str:
    """An R2 / file key that can become a relative path: no '..', no absolute path, no empty or dot-led parts."""
    if not isinstance(key, str) or not key or len(key) > 1024 or '\\' in key or '\x00' in key or key.startswith('/'):
        raise ValueError(f'bad key {key!r}')
    parts = key.split('/')
    if any(p in ('', '.', '..') or p.startswith('.') or any(ord(ch) < 32 for ch in p) for p in parts):
        raise ValueError(f'bad key {key!r}')
    return key


class HTTPError(Exception):
    def __init__(self, status, body=''):
        super().__init__(f'HTTP {status}: {short(body, 200)}')
        self.status, self.body = status, body


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Never follow a redirect: it could move the request (with the bearer token and the Access client secret) to
    another host or to plain http. Any 3xx is an error for the caller."""
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Client:
    """The `/api/mac/*` contract over HTTPS: Bearer token + Access service token headers, JSON in and out.
    Redirects are never followed (any 3xx → HTTPError), so the credentials only ever go to base_url."""

    def __init__(self, base_url: str, token: str, access_id: str | None = None, access_secret: str | None = None,
                 timeout=60, ca: str | None = None):
        self.base = check_base_url(base_url)
        self.headers = {'Authorization': f'Bearer {token}', 'User-Agent': 'meowsic-mac/1'}
        if access_id and access_secret:
            self.headers['CF-Access-Client-Id'] = access_id
            self.headers['CF-Access-Client-Secret'] = access_secret
        self.timeout = timeout
        self.ctx = ssl.create_default_context(cafile=ca) if ca else ssl.create_default_context()
        self.opener = urllib.request.build_opener(_NoRedirect(), urllib.request.HTTPSHandler(context=self.ctx))

    def url(self, path: str) -> str:
        return self.base + path

    def request(self, method, path, body=None, *, data: bytes | None = None, ctype=None, timeout=None):
        """-> (status, headers, response object). The caller reads / closes the response."""
        h = dict(self.headers)
        if body is not None:
            data, ctype = json.dumps(body).encode(), 'application/json'
        if ctype: h['Content-Type'] = ctype
        req = urllib.request.Request(self.url(path), data=data, method=method, headers=h)
        try:
            r = self.opener.open(req, timeout=timeout or self.timeout)
        except urllib.error.HTTPError as e:
            if 300 <= e.code < 400: raise HTTPError(e.code, 'redirect refused (credentials are never sent elsewhere)')
            raise HTTPError(e.code, e.read(2000).decode('utf-8', 'replace'))
        if 300 <= r.status < 400:
            r.close(); raise HTTPError(r.status, 'redirect refused')
        return r.status, r.headers, r

    def json(self, method, path, body=None, timeout=None):
        st, _, r = self.request(method, path, body, timeout=timeout)
        with r:
            raw = r.read(32 << 20)
        if st == 204 or not raw: return st, None
        try: return st, json.loads(raw)
        except ValueError: raise HTTPError(st, 'not JSON')

    def download(self, path: str, dest: Path, max_bytes: int, timeout=None) -> tuple[int, str, str]:
        """Stream to dest (refusing more than max_bytes). -> (size, sha256 hex, md5 hex)."""
        st, _, r = self.request('GET', path, timeout=timeout)
        sha, md5, n = hashlib.sha256(), hashlib.md5(), 0
        try:
            with r, open(dest, 'wb') as f:
                while True:
                    b = r.read(1 << 20)
                    if not b: break
                    n += len(b)
                    if n > max_bytes: raise ValueError(f'download larger than {max_bytes} bytes')
                    sha.update(b); md5.update(b); f.write(b)
        except BaseException:
            dest.unlink(missing_ok=True)
            raise
        return n, sha.hexdigest(), md5.hexdigest()

    def upload(self, path: str, src: Path, ctype: str, timeout=None):
        st, _, r = self.request('PUT', path, data=src.read_bytes(), ctype=ctype, timeout=timeout)
        with r: r.read()
        return st
