#!/usr/bin/env python3
"""Meowsic Mac job helper: runs the Mac jobs of the Cloudflare app on this Mac (transcribe, omr, sing, version, lyrics,
simplepiano (main note), midi, chords (Find chords online), tags (the offline tag AI), photos (the Photos album)).

Outbound only (it never listens): it polls the Worker's `POST /api/mac/jobs/claim`, downloads the job's inputs
(size + sha256 checked), runs the existing runners in a temp folder (mac/run_job.py with server/.venv's python),
heartbeats, uploads the results under fixed names and reports done / failed.

  mac/helper.py                 run forever (launchd: mac/launchd/com.emi.meowsic-mac-helper.plist)
  mac/helper.py --once          claim at most one job, run it, exit (0 = ran one or none waiting)
  mac/helper.py --check         check the settings and the Keychain items, claim nothing

Settings: ~/Library/Application Support/Meowsic/mac-cloud.json (optional, no secrets):
  {"baseUrl": "https://…", "kinds": [...], "linkHosts": [...], "pollMin": 10, "pollMax": 60}
  env MEOWSIC_CLOUD_URL overrides baseUrl. Credentials: macOS Keychain only (mac/SETUP.md).
Pause: the file ~/Library/Application Support/Meowsic/mac-helper.paused stops new claims.
Log: ~/Library/Logs/Meowsic/helper.log (ids, kinds, sizes, timings: never titles or lyric text).
Every job input is hostile: links only to allowed hosts, argv lists only (no shell), size / count / type limits,
a timeout per kind, and the temp folder is deleted afterwards.
"""
from __future__ import annotations

import argparse
import json
import os
import random
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import (KC_ACCESS_ID, KC_ACCESS_SECRET, KC_HELPER_TOKEN, REPO, STATE, Client, Fatal, HTTPError, Lock,  # noqa: E402
                    check_base_url, is_local_url, load_config, notify, short, setup_log)

log = setup_log('helper')
SCORE_VERSIONS = ('original', 'vocal', 'lead', 'duet', 'accomp', 'clear', 'pro', 'easy')
DEFAULT_KINDS = ('transcribe', 'omr', 'sing', 'version', 'lyrics', 'simplepiano', 'midi', 'chords', 'tags', 'photos')
CHORD_HOSTS = ('hopamchuan.com', 'tabs.ultimate-guitar.com')  # chords.py ALLOWED_HOSTS
# exact host names only (no "any subdomain"): a link must name one of these
DEFAULT_HOSTS = ('youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be', 'youtube-nocookie.com',
                 'www.youtube-nocookie.com', 'facebook.com', 'www.facebook.com', 'm.facebook.com', 'web.facebook.com', 'fb.watch',
                 'www.fb.watch', 'fb.com', 'www.fb.com')
# redirect / link-out endpoints on those sites (they forward to any URL): never a job's link
REDIRECT_PATHS = re.compile(r'^/(redirect|attribution_link|l\.php|lsr\.php|flx/|share/l/|linkshim)', re.I)
YTDLP_EXTRACTORS = 'youtube,facebook'
MB = 1 << 20
AUDIO_EXT = ('.mp3', '.m4a', '.aac', '.wav', '.aif', '.aiff', '.flac', '.ogg', '.opus', '.mp4', '.mov', '.m4v', '.webm')
# per kind: inputs (min, max), bytes per input, bytes in all, file types, wall-clock timeout (s)
LIMITS = {
    'transcribe': {'inputs': (0, 1), 'each': 500 * MB, 'total': 500 * MB, 'ext': AUDIO_EXT, 'timeout': 90 * 60},
    'omr': {'inputs': (1, 60), 'each': 40 * MB, 'total': 400 * MB, 'ext': ('.jpg', '.jpeg', '.png'), 'timeout': 45 * 60},
    'sing': {'inputs': (1, 1), 'each': 20 * MB, 'total': 20 * MB, 'ext': ('.musicxml', '.xml'), 'timeout': 60 * 60},
    'version': {'inputs': (1, 1), 'each': 20 * MB, 'total': 20 * MB, 'ext': ('.musicxml', '.xml'), 'timeout': 20 * 60},
    'lyrics': {'inputs': (2, 61), 'each': 40 * MB, 'total': 400 * MB, 'ext': ('.musicxml', '.xml', '.jpg', '.jpeg', '.png'), 'timeout': 60 * 60},
    'simplepiano': {'inputs': (1, 1), 'each': 20 * MB, 'total': 20 * MB, 'ext': ('.musicxml', '.xml'), 'timeout': 20 * 60},
    'midi': {'inputs': (1, 1), 'each': 20 * MB, 'total': 20 * MB, 'ext': ('.musicxml', '.xml'), 'timeout': 10 * 60},
    'chords': {'inputs': (0, 0), 'each': 0, 'total': 0, 'ext': (), 'timeout': 5 * 60},
    'tags': {'inputs': (1, 1), 'each': 20 * MB, 'total': 20 * MB, 'ext': ('.json',), 'timeout': 90 * 60},
    'photos': {'inputs': (1, 1), 'each': 20 * MB, 'total': 20 * MB, 'ext': ('.json',), 'timeout': 60 * 60},
}
V = '|'.join(SCORE_VERSIONS)
RESULT_NAMES = {  # the only result files uploaded (PUT /api/mac/jobs/<id>/files/<name>); the Worker checks the same list
    'transcribe': re.compile(rf'^({V})\.(musicxml|mid|pdf)$'),
    'version': re.compile(rf'^({V})\.(musicxml|mid|pdf)$'),
    'omr': re.compile(rf'^({V})\.(musicxml|mid|pdf|check\.json|check-p\d{{1,3}}\.jpg)$'),
    'sing': re.compile(r'^vocal\.(m4a|wav)$'),
    'lyrics': re.compile(rf'^({V})\.(musicxml|mid|pdf)$'),
    'simplepiano': re.compile(r'^clear\.(musicxml|mid|pdf)$'),
    'midi': re.compile(r'^score\.mid$'),
    'chords': re.compile(r'^result\.json$'),
    'tags': re.compile(r'^result\.json$'),
    'photos': re.compile(r'^(result\.json|page-\d{1,3}\.jpg)$'),
}
RESULT_MAX = 95 * MB  # a Worker request body on the free plan is at most 100 MB
CTYPES = {'.musicxml': 'application/vnd.recordare.musicxml+xml', '.mid': 'audio/midi', '.pdf': 'application/pdf',
          '.json': 'application/json', '.jpg': 'image/jpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav'}
CANCEL_GRACE = 30


class BadJob(Exception):
    """The job's input breaks a rule: report it failed, never run it."""


# ---------- settings ----------

class Settings:
    def __init__(self, base_url=None):
        cfg = load_config()
        self.base_url = check_base_url(base_url or os.environ.get('MEOWSIC_CLOUD_URL') or cfg.get('baseUrl') or '')
        self.kinds = [k for k in (cfg.get('kinds') or DEFAULT_KINDS) if k in LIMITS]
        self.hosts = tuple(h.lower().strip('.') for h in (cfg.get('linkHosts') or DEFAULT_HOSTS))
        self.poll_min = float(os.environ.get('MEOWSIC_HELPER_POLL_MIN') or cfg.get('pollMin') or 10)
        self.poll_max = float(os.environ.get('MEOWSIC_HELPER_POLL_MAX') or cfg.get('pollMax') or 60)
        self.python = Path(os.environ.get('MEOWSIC_HELPER_PYTHON') or REPO / 'server' / '.venv' / 'bin' / 'python')
        self.work_root = Path(tempfile.gettempdir()) / 'meowsic-helper'
        eng = os.environ.get('MEOWSIC_HELPER_STUB_ENGINES')  # tests only: fake engines, never with the real Worker
        if eng and not is_local_url(self.base_url):
            raise Fatal('MEOWSIC_HELPER_STUB_ENGINES works only with a local test server')
        self.engines = eng
        self.timeouts = {k: int(os.environ.get('MEOWSIC_HELPER_TIMEOUT') or v['timeout']) for k, v in LIMITS.items()}

    def client(self) -> Client:
        from common import secret
        return Client(self.base_url, secret(KC_HELPER_TOKEN, 'MEOWSIC_HELPER_TOKEN', self.base_url),
                      secret(KC_ACCESS_ID, 'MEOWSIC_ACCESS_ID', self.base_url, required=not is_local_url(self.base_url)),
                      secret(KC_ACCESS_SECRET, 'MEOWSIC_ACCESS_SECRET', self.base_url, required=not is_local_url(self.base_url)))


# ---------- checking a job (hostile input) ----------

def allowed_link(url, hosts) -> str:
    """https://<allowed host>/<path>?<query>, or BadJob. The host must be exactly one of `hosts` (plain a-z 0-9 . -);
    no user:pass@, no port, no backslash / control characters, no encoded slashes, no redirect endpoints."""
    if not isinstance(url, str) or len(url) > 600 or re.search(r'[\s\x00-\x1f\x7f\\]', url):
        raise BadJob('link is not allowed')
    u = urllib.parse.urlsplit(url if '://' in url else 'https://' + url)
    try: port = u.port
    except ValueError: raise BadJob('link is not allowed')
    if u.scheme not in ('http', 'https') or '@' in u.netloc or u.username or u.password or port:
        raise BadJob('link is not allowed')
    host = (u.hostname or '').lower()
    if not re.fullmatch(r'[a-z0-9.-]{1,253}', host) or u.netloc.lower().rstrip('.') != host.rstrip('.'):
        raise BadJob('link is not allowed')
    host = host.rstrip('.')
    if host not in hosts:
        raise BadJob('link is not from an allowed site')
    if re.search(r'%(2f|5c|2e|00)', u.path, re.I) or REDIRECT_PATHS.match(u.path or '/'):
        raise BadJob('link is not allowed (a redirect or an encoded path)')
    return urllib.parse.urlunsplit(('https', host, u.path or '/', u.query, ''))


def _text(v, n=200) -> str:
    if v is None: return ''
    if not isinstance(v, str): raise BadJob('a text field is not text')
    return re.sub(r'[\x00-\x1f\x7f]', ' ', v).strip()[:n]


def clean_params(kind, job, hosts) -> dict:
    """Only the keys each kind uses, each checked; everything else is dropped."""
    p = job.get('params') or {}
    if not isinstance(p, dict) or len(json.dumps(p)) > 64 * 1024: raise BadJob('params are not an object or too big')
    out = {'title': _text(job.get('title') or p.get('title')) or 'Untitled'}
    if p.get('artist'): out['artist'] = _text(p['artist'])
    if p.get('tags') is not None:
        if not isinstance(p['tags'], list) or len(p['tags']) > 30: raise BadJob('tags must be a short list')
        out['tags'] = [t for t in (_text(x, 60) for x in p['tags']) if t]
    if kind in ('transcribe', 'version'):
        outs = p.get('outputs') or ['original']
        if not isinstance(outs, list) or not outs or any(o not in SCORE_VERSIONS for o in outs): raise BadJob('unknown output version')
        out['outputs'] = list(dict.fromkeys(outs))
    if kind == 'transcribe' and p.get('url'):
        out['url'] = allowed_link(p['url'], hosts)
    if kind == 'omr' and p.get('sheetTitle'):
        out['sheetTitle'] = _text(p['sheetTitle'])
    if kind == 'lyrics' and p.get('sheetTitle'):
        out['sheetTitle'] = _text(p['sheetTitle'])
    if kind in ('sing', 'version', 'lyrics', 'simplepiano'):
        if p.get('scoreTitle'): out['scoreTitle'] = _text(p['scoreTitle'])
        if p.get('key'):
            if not isinstance(p['key'], str) or not re.fullmatch(r'[A-G][#b]?m?( (major|minor))?', p['key']): raise BadJob('bad key')
            out['key'] = p['key']
        if p.get('bpm') is not None:
            if isinstance(p['bpm'], bool) or not isinstance(p['bpm'], (int, float)) or not 20 <= p['bpm'] <= 400: raise BadJob('bad bpm')
            out['bpm'] = float(p['bpm'])
    if kind == 'sing':
        if p.get('voice') is not None:
            if not isinstance(p['voice'], str) or not re.fullmatch(r'[a-z][a-z0-9_]{1,30}', p['voice']): raise BadJob('unknown voice')
            out['voice'] = p['voice']
        if p.get('octave') is not None:
            if not isinstance(p['octave'], int) or isinstance(p['octave'], bool) or not -2 <= p['octave'] <= 2: raise BadJob('bad octave')
            out['octave'] = p['octave']
    if kind == 'simplepiano':
        sp = p.get('settings') or {}
        if not isinstance(sp, dict) or set(sp) - {'level', 'main', 'staccato', 'grace', 'marks'}: raise BadJob('bad Simple piano settings')
        lv = sp.get('level', 0)
        if isinstance(lv, bool) or not isinstance(lv, int) or not 0 <= lv <= 100: raise BadJob('bad Simple piano level')
        if any(k in sp and not isinstance(sp[k], bool) for k in ('main', 'staccato', 'grace', 'marks')): raise BadJob('bad Simple piano settings')
        out['settings'] = {'level': lv, **{k: sp.get(k, k == 'main') for k in ('main', 'staccato', 'grace', 'marks')}}
    if kind == 'chords':
        if p.get('op') == 'search':
            q = _text(p.get('q'), 200)
            if not q: raise BadJob('no search words')
            if p.get('lang', 'auto') not in ('auto', 'vi', 'en'): raise BadJob('bad language')
            out.update(op='search', q=q, lang=p.get('lang', 'auto'))
        elif p.get('op') == 'fetch':
            out.update(op='fetch', url=allowed_link(p.get('url'), CHORD_HOSTS))
            if not out['url'].startswith('https://'): raise BadJob('link is not allowed')
        else: raise BadJob('bad chords op')
    if kind == 'tags':
        if p.get('mode') not in ('autotag', 'collections'): raise BadJob('bad tags mode')
        out['mode'] = p['mode']
        if p['mode'] == 'collections':
            look = p.get('look') or []
            if not isinstance(look, list) or any(x not in ('work', 'singer', 'composer', 'language', 'occasion', 'printed') for x in look): raise BadJob('bad look')
            out['look'] = look
    if kind == 'photos':
        album = _text(p.get('album') or 'SHEET', 100)
        if not album or '/' in album or album.startswith('.'): raise BadJob('bad album name')
        out['album'] = album
    if kind in ('version', 'lyrics'):
        if p.get('sourceVersion'):
            if p['sourceVersion'] not in SCORE_VERSIONS: raise BadJob('bad source version')
            out['sourceVersion'] = p['sourceVersion']
        if p.get('sourceUrl') and kind == 'version': out['sourceUrl'] = allowed_link(p['sourceUrl'], hosts)
    return out


def check_inputs(kind, inputs) -> list[dict]:
    lim = LIMITS[kind]
    if not isinstance(inputs, list) or not lim['inputs'][0] <= len(inputs) <= lim['inputs'][1]:
        raise BadJob(f'{kind}: wrong number of input files')
    total, out = 0, []
    for n, i in enumerate(inputs, 1):
        if not isinstance(i, dict): raise BadJob('bad input entry')
        name, key, size, sha = i.get('name'), i.get('key'), i.get('size'), i.get('sha256')
        ext = Path(name).suffix.lower() if isinstance(name, str) else ''
        if ext not in lim['ext']: raise BadJob(f'{kind}: file type {ext or "?"} is not allowed')
        if not isinstance(key, str) or not key or len(key) > 512 or '..' in key.split('/') or key.startswith('/') \
                or re.search(r'[\x00-\x1f\x7f\\]', key):
            raise BadJob('bad input key')
        if isinstance(size, bool) or not isinstance(size, int) or not 0 < size <= lim['each']: raise BadJob(f'{kind}: input too big or empty')
        if not isinstance(sha, str) or not re.fullmatch(r'[0-9a-f]{64}', sha): raise BadJob('input sha256 missing')
        total += size
        out.append({'key': key, 'size': size, 'sha256': sha, 'local': f'in-{n}{".jpg" if ext == ".jpeg" else ext}'})
    if total > lim['total']: raise BadJob(f'{kind}: inputs too big in all')
    return out


def sniff(path: Path, ext: str):
    """The bytes must be what the name says (a page is a real JPEG / PNG; a score is MusicXML without entities)."""
    with open(path, 'rb') as f: head = f.read(16)
    if ext == '.jpg' and not head.startswith(b'\xff\xd8\xff'): raise BadJob('a page is not a JPEG')
    if ext == '.png' and not head.startswith(b'\x89PNG\r\n\x1a\n'): raise BadJob('a page is not a PNG')
    if ext == '.json':
        try: data = json.loads(path.read_bytes())
        except ValueError: raise BadJob('a JSON input is not JSON')
        if not isinstance(data, dict): raise BadJob('a JSON input is not an object')
    if ext in ('.musicxml', '.xml'):
        data = path.read_bytes()
        if not data.lstrip(b'\xef\xbb\xbf \t\r\n').startswith(b'<') or b'<score-partwise' not in data[:256 * 1024]:
            raise BadJob('the score is not MusicXML (score-partwise)')
        if re.search(rb'<!ENTITY', data, re.I): raise BadJob('the score declares XML entities')
        dt = re.search(rb'<!DOCTYPE[^>\[]*', data, re.I)
        if dt and re.search(rb'\b(SYSTEM|PUBLIC)\b', dt.group(0), re.I) and not re.search(rb'PUBLIC\s+"-//Recordare//DTD MusicXML [0-9.]+ (Partwise|Timewise)//EN"', dt.group(0)):
            raise BadJob('the score points to an outside DTD')


# ---------- running one job ----------

def kill_tree(pid: int, sig=signal.SIGKILL):
    """pid and every process below it (the pipelines start their own sessions, so a process group is not enough)."""
    try:
        ps = subprocess.run(['/bin/ps', '-A', '-o', 'pid=,ppid='], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.TimeoutExpired):
        ps = ''
    kids = {}
    for line in ps.splitlines():
        a = line.split()
        if len(a) == 2 and a[0].isdigit() and a[1].isdigit(): kids.setdefault(int(a[1]), []).append(int(a[0]))
    todo, seen = [pid], []
    while todo:
        p = todo.pop()
        if p in seen: continue
        seen.append(p); todo += kids.get(p, [])
    for p in reversed(seen):
        try: os.kill(p, sig)
        except (ProcessLookupError, PermissionError): pass


class Runner:
    def __init__(self, st: Settings, cl: Client, stop: threading.Event):
        self.st, self.cl, self.stop = st, cl, stop

    def claim(self):
        st, body = self.cl.json('POST', '/api/mac/jobs/claim', {'kinds': self.st.kinds})
        if st == 204 or not body or not body.get('job'): return None, 0
        return body['job'], int(body.get('leaseSeconds') or 120)

    def report_failed(self, jid, err):
        try: self.cl.json('POST', f'/api/mac/jobs/{_q(jid)}/failed', {'error': short(err, 500)})
        except Exception as e: log.warning('job %s: could not report the failure: %s', jid, short(e, 160))

    def run(self, job: dict, lease: int) -> str:
        """One claimed job, start to end. -> 'done' | 'failed' | 'cancelled' | 'lost'."""
        jid, kind = str(job.get('id') or ''), job.get('kind')
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', jid):
            log.warning('claimed a job with a bad id: ignored'); return 'failed'
        t0 = time.time()
        log.info('job %s: claimed (%s, lease %ss)', jid, kind, lease)
        self.st.work_root.mkdir(parents=True, exist_ok=True)
        # every call about this job names the lease the claim gave (the Worker refuses the others: 409 / 403)
        lid = str(job.get('lease') or '')
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,64}', lid):
            log.warning('job %s: claim without a lease id: ignored', jid); return 'failed'
        self.cl.headers['X-Lease-Id'] = lid
        work = Path(tempfile.mkdtemp(prefix=f'{jid}-', dir=self.st.work_root))
        try:
            try:
                if kind not in self.st.kinds: raise BadJob(f'kind {kind!r} is not run on this Mac')
                params = clean_params(kind, job, self.st.hosts)
                ins = check_inputs(kind, job.get('inputs') or [])
                if kind == 'transcribe' and not ins and not params.get('url'): raise BadJob('no link or audio file')
            except BadJob as e:
                log.warning('job %s: refused: %s', jid, e)
                self.report_failed(jid, f'Refused by the Mac: {e}')
                return 'failed'
            hb = Heartbeat(self.cl, jid, lease)
            hb.start()
            try:
                inputs = self.download(jid, ins, work, kind, hb)
                status, result, err = self.execute(jid, kind, params, inputs, work, hb)
                if hb.lost:
                    log.warning('job %s: lease lost or cancelled in the cloud: nothing reported', jid)
                    return 'lost'
                if status == 'done':
                    self.upload(jid, kind, result, work / 'out')
                    hb.stop()
                    self.cl.json('POST', f'/api/mac/jobs/{_q(jid)}/done', {'result': result})
                    log.info('job %s: done in %ds (%d file(s))', jid, time.time() - t0, len(list((work / 'out').iterdir())))
                    return 'done'
                hb.stop()
                if status == 'cancelled' and self.stop.is_set(): err = 'the Mac helper stopped'
                self.report_failed(jid, err or status)
                log.info('job %s: %s in %ds: %s', jid, status, time.time() - t0, short(err, 200))
                return 'failed'
            except BadJob as e:
                hb.stop()
                log.warning('job %s: refused: %s', jid, e)
                self.report_failed(jid, f'Refused by the Mac: {e}')
                return 'failed'
            except Exception as e:
                hb.stop()
                log.warning('job %s: failed: %s', jid, short(e, 300))
                if not hb.lost: self.report_failed(jid, f'Mac helper: {short(e, 300)}')
                return 'failed'
            finally:
                hb.stop()
        finally:
            self.cl.headers.pop('X-Lease-Id', None)
            shutil.rmtree(work, ignore_errors=True)

    def download(self, jid, ins, work: Path, kind, hb) -> list[Path]:
        d = work / 'in'
        d.mkdir()
        out = []
        for i in ins:
            dest = d / i['local']
            try:
                n, sha, _ = self.cl.download(f'/api/mac/files/{_q(i["key"], "/")}', dest, i['size'], timeout=300)
            except ValueError as e:
                raise BadJob(str(e))
            if n != i['size'] or sha != i['sha256']:
                raise BadJob('an input file does not match its size / sha256')
            sniff(dest, dest.suffix)
            out.append(dest)
            if hb.lost: raise RuntimeError('lease lost during download')
        log.info('job %s: %d input(s), %d bytes', jid, len(out), sum(p.stat().st_size for p in out))
        return out

    def execute(self, jid, kind, params, inputs, work: Path, hb):
        spec = {'id': jid, 'kind': kind, 'title': params.pop('title'), 'params': params, 'inputs': [{'path': str(p)} for p in inputs]}
        (work / 'spec.json').write_text(json.dumps(spec))
        if not self.st.python.exists(): raise RuntimeError(f'{self.st.python} is missing')
        cmd = [str(self.st.python), '-I', str(REPO / 'mac' / 'run_job.py'), '--work', str(work), '--spec', str(work / 'spec.json')]
        env = {'PATH': '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', 'HOME': str(Path.home()),
               'TMPDIR': str(work), 'LANG': 'en_US.UTF-8', 'MEOWSIC_DATA': str(work / 'lib'), 'PYTHONUNBUFFERED': '1',
               'MEOWSIC_YTDLP_EXTRACTORS': YTDLP_EXTRACTORS,
               **{k: v for k, v in os.environ.items() if k in ('HF_HUB_CACHE', 'TORCH_HOME', 'MEOWSIC_PDF', 'MEOWSIC_CHORDS', 'MEOWSIC_SOULX')}}
        if self.st.engines:  # tests: fake engines, and their STUB_* switches
            cmd += ['--engines', self.st.engines]
            env.update({k: v for k, v in os.environ.items() if k.startswith('STUB_')})
        proc = subprocess.Popen(cmd, cwd=str(work), env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                start_new_session=True)
        final, deadline, cancel_at = None, time.time() + self.st.timeouts[kind], None
        reason = ''
        lines = []

        def read():
            for line in proc.stdout: lines.append(line)
        rt = threading.Thread(target=read, daemon=True)
        rt.start()
        while True:
            while lines:
                line = lines.pop(0)
                if not line.startswith('@@ '): continue
                try: ev = json.loads(line[3:])
                except ValueError: continue
                if ev.get('ev') == 'progress': hb.set(ev.get('stage'), ev.get('progress'), ev.get('msg'))
                elif ev.get('ev') == 'result': final = ev
            if proc.poll() is not None and not rt.is_alive():
                while lines:
                    line = lines.pop(0)
                    if line.startswith('@@ '):
                        try: ev = json.loads(line[3:])
                        except ValueError: continue
                        if ev.get('ev') == 'result': final = ev
                break
            if cancel_at is None and (hb.lost or self.stop.is_set() or time.time() > deadline):
                reason = 'timed out' if time.time() > deadline else 'cancelled'
                log.info('job %s: %s: stopping the runner', jid, reason)
                (work / 'cancel').touch()
                cancel_at = time.time()
            if cancel_at and time.time() - cancel_at > CANCEL_GRACE:
                kill_tree(proc.pid)
            time.sleep(0.2)
        kill_tree(proc.pid)  # nothing may outlive the job (e.g. a pipeline child in its own session)
        if reason == 'timed out':
            return 'failed', None, f'took longer than {self.st.timeouts[kind] // 60} min'
        if not final:
            return 'failed', None, f'the runner stopped (exit {proc.returncode})'
        return final['status'], final.get('result'), final.get('error') or ''

    def upload(self, jid, kind, result, out: Path):
        """Every file named in the result, checked against the fixed list for its kind, then PUT."""
        names = []
        for s in result.get('scores') or []:
            for k, v in (s.get('files') or {}).items():
                names += v if isinstance(v, list) else [v]
        names += list(((result.get('vocal') or {}).get('files') or {}).values())
        names += [n for n in result.get('files') or [] if n not in names]  # midi, chords, tags, photos
        if not names: raise RuntimeError('no result files')
        for n in names:
            if not isinstance(n, str) or not RESULT_NAMES[kind].fullmatch(n): raise RuntimeError(f'unexpected result name {n!r}')
            p = out / n
            if not p.is_file() or p.is_symlink(): raise RuntimeError(f'result file {n} is missing')
            if p.stat().st_size > RESULT_MAX: raise RuntimeError(f'result file {n} is too big')
        for n in names:
            p = out / n
            self.cl.upload(f'/api/mac/jobs/{_q(jid)}/files/{_q(n)}', p, CTYPES.get(p.suffix, 'application/octet-stream'), timeout=600)
        log.info('job %s: uploaded %d file(s), %d bytes', jid, len(names), sum((out / n).stat().st_size for n in names))


def _q(s, safe=''):
    return urllib.parse.quote(str(s), safe=safe)


class Heartbeat(threading.Thread):
    """POST /api/mac/jobs/<id>/heartbeat every lease/3 s (≤ 30 s) with the newest progress. A 404 / 409 / 410, or
    {cancelled: true} / {status: 'cancelled'} in the answer, means the job is no longer ours: `lost`."""

    def __init__(self, cl, jid, lease):
        super().__init__(daemon=True)
        self.cl, self.jid, self.every = cl, jid, max(2.0, min(30.0, lease / 3))
        self.state = {'progress': 0, 'message': None}
        self.lost, self._stop, self._dirty = False, threading.Event(), True

    def set(self, stage, progress, msg):
        self.state = {'stage': stage, 'progress': progress, 'message': short(msg, 300) if msg else self.state.get('message')}
        self._dirty = True

    def stop(self):
        self._stop.set()

    def run(self):
        fails = 0
        while not self._stop.wait(self.every):
            try:
                _, body = self.cl.json('POST', f'/api/mac/jobs/{_q(self.jid)}/heartbeat', self.state, timeout=30)
                fails = 0
                if isinstance(body, dict) and (body.get('cancelled') or body.get('status') == 'cancelled'):
                    self.lost = True; return
            except HTTPError as e:
                if e.status in (404, 409, 410): self.lost = True; return
                fails += 1
            except Exception:
                fails += 1
            if fails and fails % 5 == 0: log.warning('job %s: %d heartbeats failed in a row', self.jid, fails)


# ---------- the loop ----------

def loop(st: Settings, once=False):
    stop = threading.Event()
    for s in (signal.SIGTERM, signal.SIGINT):
        signal.signal(s, lambda *_: stop.set())
    cl = st.client()
    r = Runner(st, cl, stop)
    wait, errors, warned = st.poll_min, 0, False
    log.info('helper started: %s, kinds %s', st.base_url, ','.join(st.kinds))
    while not stop.is_set():
        if (STATE / 'mac-helper.paused').exists():
            if once: return 0
            stop.wait(60); continue
        try:
            job, lease = r.claim()
            errors = 0
        except HTTPError as e:
            errors += 1
            if e.status in (401, 403):
                log.error('claim refused (HTTP %s): check the Keychain token / Access service token', e.status)
                if not warned: notify('Meowsic Mac helper', f'The cloud refused the helper (HTTP {e.status}): check the Keychain items'); warned = True
                if once: return 2
                stop.wait(900); continue
            log.warning('claim failed: %s', e)
            job = None
        except Exception as e:  # network down, DNS after wake …
            errors += 1
            log.warning('claim failed: %s', short(e, 200))
            job = None
        if job:
            r.run(job, lease)
            wait = st.poll_min
            if once: return 0
            continue
        if once: return 0 if not errors else 1
        if errors: wait = min(300.0, st.poll_min * 2 ** min(errors, 6))
        else: wait = min(st.poll_max, wait * 1.5)
        stop.wait(wait * random.uniform(0.85, 1.15))
    log.info('helper stopped')
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--once', action='store_true')
    ap.add_argument('--check', action='store_true')
    ap.add_argument('--url', help='the Worker base URL (else mac-cloud.json baseUrl / MEOWSIC_CLOUD_URL)')
    a = ap.parse_args(argv)
    try:
        st = Settings(a.url)
        if a.check:
            st.client()
            print(f'ok: {st.base_url}, kinds {", ".join(st.kinds)}, python {st.python} ({"found" if st.python.exists() else "MISSING"})')
            return 0
        with Lock('.mac-helper.lock'):
            return loop(st, once=a.once)
    except Fatal as e:
        log.error('%s', e)
        return 2


if __name__ == '__main__':
    sys.exit(main())
