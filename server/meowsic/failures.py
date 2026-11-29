"""Failed jobs (Developer → Failed jobs, #/failed): a lasting record of every score transcription or creation
that failed, from every source — a YouTube / Facebook link, an audio file, a sheet photo (photo → score),
Add sheet music (Photos album, sheet upload), an AI score (POST /api/items), and the other score jobs
(lyrics, sing, version).

Each row: when, source, the input's name and ids (job, items, link, file), the stage that failed, the error
and its traceback, and a retry handle. Rows are never pruned: the daily clean-up (dailycleanup.py) does not
know this table, and an audio file that failed is copied to <data>/failed/<id>/ so a Retry still works after
its job folder is cleaned up.

Written by: JobContext.update(status='failed') and jobs.recover (jobs.py), the photo-reading session
(photoimport.py), and `create_failures` (a middleware on the create endpoints: any 4xx / 5xx except 409 / 423,
or a crash). `backfill` (every start, idempotent) adds failed jobs from the job table and from server.log.

  GET  /api/failures              newest first: {rows, total}
  POST /api/failures/{id}/retry   runs it again: a new job (job failures) or the same request (AI score / link
                                  requests); {job} | {item}. The new job's own failure gets its own row.
"""
import json
import re
import shutil
import traceback
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request

from .db import connect, now_ms, platform_of, uid
from .items import conn

router = APIRouter(prefix='/api/failures')

SCORE_JOBS = ('transcribe', 'omr', 'version', 'lyrics', 'sing')  # job kinds that make a score
STAGES = {  # job.stage index -> its name (runners.py STAGES / GEN_STAGES / OMR_STEP)
    'transcribe': ['Download audio', 'Separate voice and instruments', 'Find the notes', 'Read the lyrics',
                   'Find key, beat and chords', 'Write the score', 'Draw the pages'],
    'version': ['Read the score', 'Arrange', 'Write the score', 'Draw the pages'],
    'omr': ['Read the notes', 'Read the words and chords', 'Check the bars', 'Save'],
}
CREATE_PATHS = (  # (method, path regex, source, retry by replaying the JSON body)
    ('POST', re.compile(r'/api/jobs'), None, True),
    ('POST', re.compile(r'/api/jobs/upload'), 'upload', False),
    ('POST', re.compile(r'/api/items'), None, True),
    ('POST', re.compile(r'/api/sheets'), 'sheet-upload', False),
    ('POST', re.compile(r'/api/photos/sessions'), 'photos', False),
    ('POST', re.compile(r'/api/photos/sessions/[^/]+/import'), 'photos', False),
)
SKIP_STATUS = (409, 423)  # "nothing new" / "being edited": the request was fine, try later
MAX_BODY = 4 << 20


def ensure_schema(c):
    c.executescript("""
    CREATE TABLE IF NOT EXISTS failure (   -- failed score transcriptions / creations (never pruned)
        id        TEXT PRIMARY KEY,
        at        INTEGER NOT NULL,
        source    TEXT NOT NULL,           -- youtube | facebook | link | upload | sheet | photos | sheet-upload | ai-score | version | lyrics | sing | other
        name      TEXT NOT NULL DEFAULT '',-- the title / file / link asked for
        refs      TEXT NOT NULL DEFAULT '{}', -- JSON: url, file, itemIds, fromItemId, sheetId, path, status
        job_id    TEXT NOT NULL DEFAULT '',
        stage     TEXT NOT NULL DEFAULT '',
        error     TEXT NOT NULL DEFAULT '',
        trace     TEXT NOT NULL DEFAULT '',
        retry     TEXT NOT NULL DEFAULT '',-- JSON handle ({kind: job, ...} | {kind: request, path, body}); '' = can't
        retried_at INTEGER,
        retry_job TEXT NOT NULL DEFAULT '',
        origin    TEXT NOT NULL DEFAULT 'live'  -- live | backfill
    );
    CREATE INDEX IF NOT EXISTS failure_at ON failure(at);
    CREATE UNIQUE INDEX IF NOT EXISTS failure_job ON failure(job_id) WHERE job_id <> '';
    """)
    c.commit()


def _add(c, *, at=None, source, name='', refs=None, job_id='', stage='', error='', trace='', retry=None, origin='live'):
    fid = uid('fail')
    c.execute('INSERT OR IGNORE INTO failure(id, at, source, name, refs, job_id, stage, error, trace, retry, origin) '
              'VALUES (?,?,?,?,?,?,?,?,?,?,?)',
              (fid, at or now_ms(), source, (name or '')[:300], json.dumps(refs or {}), job_id or '', stage or '',
               (error or '')[:4000], (trace or '')[-20000:], json.dumps(retry) if retry else '', origin))
    c.commit()
    return fid


# ---------- jobs ----------

def _job_source(kind, params, source):
    if kind == 'transcribe':
        if params.get('upload'): return 'upload'
        p = platform_of(params.get('url') or '')
        return {'YouTube': 'youtube', 'Facebook': 'facebook'}.get(p, 'link')
    return {'omr': 'sheet'}.get(kind, kind)


def _stage_name(kind, stage):
    names = STAGES.get(kind)
    if names and isinstance(stage, int) and 0 <= stage < len(names): return names[stage]
    return f'Step {stage + 1}' if isinstance(stage, int) else ''


def _keep_upload(cfg, fid, path):
    """A failed audio file, kept out of the job folder (cleaned after 24 h) so Retry can use it."""
    try:
        src = Path(path)
        if not src.is_file(): return None
        d = cfg.data / 'failed' / fid
        d.mkdir(parents=True, exist_ok=True)
        dst = d / src.name
        try: dst.hardlink_to(src)
        except OSError: shutil.copy2(src, dst)
        return str(dst)
    except OSError:
        return None


def record_job(cfg, job_id, error='', trace='', origin='live', at=None, c=None):
    """One failed job (a score kind) -> a failure row; again for the same job is a no-op."""
    own = c is None
    c = c or connect(cfg)
    try:
        ensure_schema(c)
        j = c.execute('SELECT * FROM job WHERE id=?', (job_id,)).fetchone()
        if not j or j['kind'] not in SCORE_JOBS: return None
        if c.execute('SELECT 1 FROM failure WHERE job_id=?', (job_id,)).fetchone(): return None
        orig = c.execute('SELECT id FROM failure WHERE retry_job=?', (job_id,)).fetchone()
        if orig:  # a Retry that failed again: the first row says so (no second row; the list stays short)
            log = json.loads(j['log'] or '[]')
            err = error or next((e['msg'] for e in reversed(log) if str(e.get('msg', '')).startswith('Failed')), 'Failed')
            c.execute('UPDATE failure SET error=?, trace=?, stage=? WHERE id=?',
                      (re.sub(r'^Failed:\s*', '', err)[:4000], (trace or '')[-20000:], _stage_name(j['kind'], j['stage']), orig['id']))
            c.commit()
            return orig['id']
        params = json.loads(j['params'] or '{}')
        log = json.loads(j['log'] or '[]')
        if not error:
            error = next((e['msg'] for e in reversed(log) if str(e.get('msg', '')).startswith('Failed')), 'Failed')
        error = re.sub(r'^Failed:\s*', '', error)
        refs = {k: params[k] for k in ('url', 'fromItemId', 'sheetId') if params.get(k)}
        if params.get('upload'): refs['file'] = Path(params['upload']).name
        fid = uid('fail')
        retry = {'kind': 'job', 'jobKind': j['kind'], 'title': j['title'], 'source': j['source'],
                 'outputs': json.loads(j['outputs'] or '[]'), 'params': params}
        if params.get('upload'):
            kept = _keep_upload(cfg, fid, params['upload'])
            if kept: retry['params'] = {**params, 'upload': kept}
            else: retry = None
        c.execute('INSERT OR IGNORE INTO failure(id, at, source, name, refs, job_id, stage, error, trace, retry, origin) '
                  'VALUES (?,?,?,?,?,?,?,?,?,?,?)',
                  (fid, at or j['done_at'] or now_ms(), _job_source(j['kind'], params, j['source']), j['title'][:300],
                   json.dumps(refs), job_id, _stage_name(j['kind'], j['stage']), error[:4000], (trace or '')[-20000:],
                   json.dumps(retry) if retry else '', origin))
        c.commit()
        return fid
    finally:
        if own: c.close()


# ---------- requests (AI score, sheet upload, Photos, a bad link) ----------

def _request_source(path, body, fixed):
    if fixed: return fixed
    if path == '/api/items':
        return 'ai-score' if body.get('ai') or body.get('kind') == 'score' else 'other'
    kind = body.get('kind') or 'transcribe'
    if kind == 'transcribe':
        p = platform_of(body.get('url') or body.get('source') or '')
        return {'YouTube': 'youtube', 'Facebook': 'facebook'}.get(p, 'link')
    return {'omr': 'sheet'}.get(kind, kind)


def record_request(cfg, method, path, status, body, error, trace=''):
    for m, rx, fixed, replay in CREATE_PATHS:
        if m == method and rx.fullmatch(path): break
    else:
        return None
    body = body if isinstance(body, dict) else {}
    if path == '/api/items' and body.get('kind') not in (None, 'score'): return None  # chord charts, file-less sheets
    if path == '/api/jobs' and (body.get('kind') or 'transcribe') not in SCORE_JOBS: return None
    name = str(body.get('title') or body.get('album') or body.get('url') or '')
    refs = {k: body[k] for k in ('url', 'fromItemId', 'sheetId', 'id') if body.get(k)}
    refs.update({'path': path, 'status': status})
    retry = None
    if replay and body:
        raw = json.dumps(body)
        if len(raw) <= MAX_BODY: retry = {'kind': 'request', 'path': path, 'body': body}
    c = connect(cfg)
    try:
        ensure_schema(c)
        return _add(c, source=_request_source(path, body, fixed), name=name, refs=refs, stage='Request',
                    error=error or f'HTTP {status}', trace=trace, retry=retry)
    finally:
        c.close()


def record_other(cfg, source, name, error, trace='', refs=None, stage=''):
    c = connect(cfg)
    try:
        ensure_schema(c)
        return _add(c, source=source, name=name, refs=refs, stage=stage, error=error, trace=trace)
    finally:
        c.close()


async def create_failures(request: Request, call_next):
    """Middleware: a failed create request (4xx / 5xx except 409 / 423, or a crash) is recorded."""
    method, path = request.method, request.url.path
    if method != 'POST' or not any(rx.fullmatch(path) for m, rx, _, _ in CREATE_PATHS):
        return await call_next(request)
    body = {}
    if 'json' in (request.headers.get('content-type') or ''):
        try: body = json.loads(await request.body() or b'{}')
        except ValueError: body = {}
    cfg = request.app.state.cfg
    try:
        resp = await call_next(request)
    except Exception as e:
        try: record_request(cfg, method, path, 500, body, f'{type(e).__name__}: {e}', traceback.format_exc())
        except Exception: pass
        raise
    if resp.status_code < 400 or resp.status_code in SKIP_STATUS: return resp
    from starlette.responses import Response
    raw = b''.join([chunk async for chunk in resp.body_iterator])
    try: detail = json.loads(raw).get('detail')
    except (ValueError, AttributeError): detail = raw.decode('utf-8', 'replace')[:500]
    try: record_request(cfg, method, path, resp.status_code, body, detail if isinstance(detail, str) else json.dumps(detail))
    except Exception: pass
    return Response(raw, status_code=resp.status_code, headers=dict(resp.headers), media_type=resp.media_type)


# ---------- backfill: the job table + server.log ----------

LOG_FAIL = re.compile(r'^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d),\d+ WARNING meowsic transcription (job-[a-z0-9]+) failed: (.*)$')
LOG_LINE = re.compile(r'^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d,\d+ ')
LOG_REQ = re.compile(r'^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d),\d+ INFO uvicorn\.access \S+ - "(POST) (/api/\S+) HTTP/[\d.]+" (\d{3})')


def _log_ms(s):
    import datetime
    return int(datetime.datetime.strptime(s, '%Y-%m-%d %H:%M:%S').timestamp() * 1000)


def scan_log(path):
    """server.log -> ({job id: (at, error, trace)}, [(at, path, status)] failed create requests)."""
    jobs, reqs = {}, []
    try: lines = Path(path).read_text(errors='replace').splitlines()
    except OSError: return jobs, reqs
    i = 0
    while i < len(lines):
        m = LOG_FAIL.match(lines[i])
        if m:
            j = i + 1
            while j < len(lines) and not LOG_LINE.match(lines[j]): j += 1
            jobs[m.group(2)] = (_log_ms(m.group(1)), m.group(3).strip(), '\n'.join(lines[i + 1:j]).strip())
            i = j
            continue
        r = LOG_REQ.match(lines[i])
        if r and int(r.group(4)) >= 400 and int(r.group(4)) not in SKIP_STATUS:
            p = r.group(3).split('?')[0]
            if any(m_ == 'POST' and rx.fullmatch(p) for m_, rx, _, _ in CREATE_PATHS):
                reqs.append((_log_ms(r.group(1)), p, int(r.group(4))))
        i += 1
    return jobs, reqs


def backfill(cfg):
    """Every failed score job (job table) and failed create request (server.log) not recorded yet. Idempotent."""
    c = connect(cfg)
    try:
        ensure_schema(c)
        logged, reqs = scan_log(cfg.work_dir / 'server.log')
        n = 0
        for r in c.execute("SELECT id FROM job WHERE status='failed' AND kind IN (%s) ORDER BY started_at" % ','.join('?' * len(SCORE_JOBS)), SCORE_JOBS).fetchall():
            at, err, tr = logged.get(r['id'], (None, '', ''))
            if record_job(cfg, r['id'], error=err, trace=tr, origin='backfill', c=c): n += 1
        have = {(row['at'], json.loads(row['refs']).get('path')) for row in c.execute("SELECT at, refs FROM failure WHERE origin='backfill' AND job_id=''")}
        for at, p, st in reqs:
            if (at, p) in have: continue
            fixed = next((f for m, rx, f, _ in CREATE_PATHS if rx.fullmatch(p)), None)
            _add(c, at=at, source=fixed or 'other', refs={'path': p, 'status': st}, stage='Request',
                 error=f'HTTP {st} (the reason was not logged)', origin='backfill')
            n += 1
        return n
    finally:
        c.close()


# ---------- API ----------

def _row(r, jobs):
    retry = json.loads(r['retry']) if r['retry'] else None
    rj = jobs.get(r['retry_job'])
    return {'id': r['id'], 'at': r['at'], 'source': r['source'], 'name': r['name'], 'refs': json.loads(r['refs'] or '{}'),
            'jobId': r['job_id'], 'stage': r['stage'], 'error': r['error'], 'trace': r['trace'],
            'canRetry': bool(retry), 'retriedAt': r['retried_at'], 'retryJob': r['retry_job'],
            'retryStatus': rj, 'origin': r['origin']}


@router.get('')
def list_failures(limit: int = 50, c=Depends(conn)):
    ensure_schema(c)
    rows = c.execute('SELECT * FROM failure ORDER BY at DESC LIMIT ?', (max(1, min(limit, 500)),)).fetchall()
    ids = [r['retry_job'] for r in rows if r['retry_job']]
    jobs = {j['id']: j['status'] for j in c.execute('SELECT id, status FROM job WHERE id IN (%s)' % ','.join('?' * len(ids)), ids)} if ids else {}
    return {'rows': [_row(r, jobs) for r in rows], 'total': c.execute('SELECT COUNT(*) FROM failure').fetchone()[0]}


@router.post('/{fid}/retry')
def retry_failure(fid: str, request: Request, c=Depends(conn)):
    ensure_schema(c)
    r = c.execute('SELECT * FROM failure WHERE id=?', (fid,)).fetchone()
    if not r: raise HTTPException(404, 'No such failure')
    h = json.loads(r['retry']) if r['retry'] else None
    if not h: raise HTTPException(409, 'This one can’t be retried from here — add it again')
    if r['retry_job'] and c.execute("SELECT 1 FROM job WHERE id=? AND status IN ('queued','running')", (r['retry_job'],)).fetchone():
        raise HTTPException(409, 'The retry is still running')
    out = {}
    if h['kind'] == 'job':
        from .jobs import start_job
        up = h['params'].get('upload')
        if up and not Path(up).is_file(): raise HTTPException(410, 'The audio file is gone — add it again')
        if h['jobKind'] == 'sing' and h['params'].get('fromItemId'):
            from .voice import make_it_sing
            c2 = request.app.state.connect()
            try: job = make_it_sing(h['params']['fromItemId'], request, {k: h['params'][k] for k in ('voice', 'octave') if k in h['params']}, c=c2, cf=request.app.state.cfg)
            finally: c2.close()
        else:
            job = start_job(request.app, h['jobKind'], h['title'], h['source'], h['outputs'], h['params'])
        out = {'job': job}
    elif h['kind'] == 'request' and h['path'] == '/api/jobs':
        from .jobs import create_job
        out = {'job': create_job(request, dict(h['body']))}
    elif h['kind'] == 'request' and h['path'] == '/api/items':
        from .items import create_item
        c2 = request.app.state.connect()
        try:
            body = {k: v for k, v in h['body'].items() if k != 'id'}
            out = {'item': create_item(request, body, c=c2, cf=request.app.state.cfg)}
            c2.commit()
        finally:
            c2.close()
    else:
        raise HTTPException(409, 'This one can’t be retried from here')
    c.execute('UPDATE failure SET retried_at=?, retry_job=? WHERE id=?', (now_ms(), (out.get('job') or {}).get('id', ''), fid))
    c.commit()
    return out
