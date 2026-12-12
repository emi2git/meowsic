"""FastAPI app: /api/* JSON plus the web/ UI as static files (never cached)."""
import json
import threading
from contextlib import asynccontextmanager

from fastapi import Body, Depends, FastAPI
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles

from . import ai, backup, editsafe, editnotes_api, barcheck_api, booksplit, chords, cleanup, dailycleanup, items, jobs, lyrics_api, organize, pages, photoimport, runners, scorechords, simplepiano_api, staffmove, titles, undo, versions, voice
from .db import WEB_DIR, Config, connect, init_db, log_event
from .items import conn
from . import feedback  # Utilities → Feedback
from . import failures  # Developer → Failed jobs
from . import completeinfo  # Manage library → Complete info
from . import livestate  # /api/deploy/*: what scripts/deploy needs, over HTTP
from .version import version


def create_app(data=None, background=True) -> FastAPI:
    cfg = Config.from_env(data)
    init_db(cfg)
    c0 = connect(cfg); photoimport.ensure_schema(c0); c0.close()  # sheet_page.photo_id + photo_import (From Photos)
    c0 = connect(cfg); feedback.ensure_schema(c0); c0.close()  # feedback + feedback_history tables
    c0 = connect(cfg); completeinfo.ensure_schema(c0); c0.close()  # info_mark (Complete info: skip / don't know)
    c0 = connect(cfg); failures.ensure_schema(c0); c0.close()  # failure (Developer → Failed jobs)
    jobs.recover(cfg)
    try: failures.backfill(cfg)  # failed jobs from the job table + server.log (idempotent)
    except Exception as e: __import__('logging').getLogger('meowsic').warning('failure backfill: %s', e)
    livestate.mirror_ca(cfg)  # the CA where launchd scripts can read it (not ~/Documents)
    stop = threading.Event()

    @asynccontextmanager
    async def lifespan(app):
        if background:
            threading.Thread(target=backup.daily_loop, args=(cfg, stop), daemon=True).start()
            threading.Thread(target=dailycleanup.daily_loop, args=(cfg, stop), daemon=True).start()  # 24 h Undo, then old copies go
        yield
        stop.set()

    app = FastAPI(title='Meowsic', lifespan=lifespan)
    app.state.cfg = cfg
    app.state.connect = lambda: connect(cfg)
    app.state.job_runner = runners.dispatch
    app.state.restartable = False  # __main__ sets it: POST /api/deploy/restart re-executes the process

    @app.middleware('http')
    async def no_store(request, call_next):
        resp = await call_next(request)
        if 'cache-control' not in resp.headers: resp.headers['Cache-Control'] = 'no-store'  # page images set their own (no-cache + ETag)
        return resp

    app.middleware('http')(editsafe.lock_middleware)
    app.middleware('http')(livestate.activity_middleware)  # who asked what when (deploy quiet check)
    app.middleware('http')(failures.create_failures)  # a failed create request -> Developer → Failed jobs  # 423 while Edit notes is open on the item (editsafe.py)

    for r in (editsafe.router, items.router, jobs.router, backup.router, chords.router, ai.router, cleanup.router, pages.router, booksplit.router, titles.router, versions.router, photoimport.router, undo.router, voice.router, lyrics_api.router, barcheck_api.router, simplepiano_api.router, scorechords.router, dailycleanup.router, organize.router, editnotes_api.router):
        app.include_router(r)
    app.include_router(feedback.router)
    app.include_router(completeinfo.router)
    app.include_router(failures.router)
    app.include_router(livestate.router)

    @app.get('/api/health')
    def health():
        """The app's 'is the Mac there?' ping, and what is running: {ok, data, sha, serverSha, shell} (version.py)."""
        return {'ok': True, 'data': str(cfg.data), **version()}

    # ---- settings: {key: any JSON} ----
    @app.get('/api/settings')
    def get_settings(c=Depends(conn)):
        return {k: json.loads(v) for k, v in c.execute('SELECT key, value FROM setting')}

    @app.put('/api/settings')
    def put_settings(body: dict = Body(...), c=Depends(conn)):
        """Merge keys; a null value removes the key."""
        for k, v in body.items():
            if v is None: c.execute('DELETE FROM setting WHERE key=?', (k,))
            else: c.execute('INSERT OR REPLACE INTO setting VALUES (?,?)', (k, json.dumps(v)))
        return get_settings(c)

    # ---- activity: GET /api/activity and POST /api/activity/{id}/undo are in undo.py ----
    @app.post('/api/activity', status_code=201)
    def add_activity(body: dict = Body(...), c=Depends(conn)):
        log_event(c, body['type'], body.get('title', ''), body.get('detail', ''))
        return {'ok': True}

    if WEB_DIR.is_dir():
        # the page carries the version it was built with (<meta name="meowsic-build">): web/js/update.js compares it
        # with /api/health and updates itself when the Mac has newer code, so a cached old shell never lingers
        @app.get('/', include_in_schema=False)
        @app.get('/index.html', include_in_schema=False)
        def index_page():
            v = version()
            html = (WEB_DIR / 'index.html').read_text()
            return HTMLResponse(html.replace('<meta name="meowsic-build" content="">', f'<meta name="meowsic-build" content="{v["shell"]} {v["sha"]}">', 1))

        app.mount('/', StaticFiles(directory=WEB_DIR, html=True), name='web')
    return app
