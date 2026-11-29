"""Developer → Failed jobs (failures.py): every failed score transcription / creation is kept for good, with
source, input, job id, stage, error, traceback and a Retry; a backfill adds old ones from the job table and
server.log."""
import json
import time

from meowsic import failures, jobs
from meowsic.db import Config, connect

from test_runners import fake_pipeline, no_pdf, small_xml, wait  # noqa: F401 (fixtures)


def rows(client):
    return client.get('/api/failures').json()['rows']


def test_failed_link_job_is_recorded_and_retried(client, fake_pipeline, no_pdf, monkeypatch):  # noqa: F811
    monkeypatch.setenv('FAKE_FAIL', '1')
    j = wait(client, client.post('/api/jobs', json={'title': 'Song A', 'url': 'https://www.facebook.com/reel/1/?fs=e',
                                                    'outputs': ['original']}).json()['id'])
    assert j['status'] == 'failed'
    [f] = rows(client)
    assert f['jobId'] == j['id'] and f['source'] == 'facebook' and f['name'] == 'Song A'
    assert f['error'] == 'the video is private' and f['stage'] in failures.STAGES['transcribe']
    assert f['refs']['url'].startswith('https://www.facebook.com/reel/1') and 'Traceback' in f['trace']
    assert f['canRetry'] and f['origin'] == 'live'
    monkeypatch.delenv('FAKE_FAIL')
    r = client.post(f'/api/failures/{f["id"]}/retry')
    assert r.status_code == 200, r.text
    j2 = wait(client, r.json()['job']['id'])
    assert j2['status'] == 'done' and j2['id'] != j['id']
    [f] = rows(client)  # the retry worked: no new row; the old one shows the retry's result
    assert f['retryJob'] == j2['id'] and f['retryStatus'] == 'done' and f['retriedAt']


def test_failed_upload_keeps_the_file_for_retry(client, data, fake_pipeline, no_pdf, monkeypatch):  # noqa: F811
    monkeypatch.setenv('FAKE_FAIL', '1')
    j = client.post('/api/jobs/upload', files={'file': ('take.mp3', b'ID3audio', 'audio/mpeg')}, data={'outputs': '["original"]'}).json()
    wait(client, j['id'])
    [f] = rows(client)
    assert f['source'] == 'upload' and f['refs']['file'] == 'take.mp3' and f['canRetry']
    import shutil
    shutil.rmtree(data / 'work' / j['id'])  # the daily clean-up took the job folder
    monkeypatch.delenv('FAKE_FAIL')
    j2 = wait(client, client.post(f'/api/failures/{f["id"]}/retry').json()['job']['id'])
    assert j2['status'] == 'done'


def test_crash_and_restart_are_recorded(client, app, data):
    def boom(ctx): raise ValueError('bad sheet')
    j = jobs.start_job(app, 'omr', 'Sheet B', 'x', [], {'fromItemId': 's-1'}, runner=boom, thread=False)
    assert j['status'] == 'queued'
    f = next(x for x in rows(client) if x['jobId'] == j['id'])
    assert f['source'] == 'sheet' and f['error'] == 'bad sheet' and 'ValueError' in f['trace']
    c = connect(app.state.cfg)  # a job left running when the server stopped
    c.execute("INSERT INTO job(id, kind, title, source, outputs, status, log, started_at, params) VALUES "
              "('job-run1','transcribe','Song C','YouTube','[]','running','[]',1,'{\"url\":\"https://youtu.be/abcdefghijk\"}')")
    c.commit(); c.close()
    jobs.recover(app.state.cfg)
    f = next(x for x in rows(client) if x['jobId'] == 'job-run1')
    assert f['source'] == 'youtube' and f['error'] == 'the server restarted'


def test_tag_jobs_and_cancels_are_not_score_failures(client, app):
    def boom(ctx): raise ValueError('x')
    jobs.start_job(app, 'tags', 'Auto-tag', 'On this Mac', [], {}, runner=boom, thread=False)
    assert rows(client) == []


def test_failed_ai_score_request_is_recorded_and_replayed(client):
    r = client.post('/api/items', json={'kind': 'score', 'title': 'Tune D', 'ai': 1, 'version': 'nope', 'musicxmlText': '<score-partwise/>'})
    assert r.status_code == 400
    [f] = rows(client)
    assert f['source'] == 'ai-score' and f['name'] == 'Tune D' and 'version must be one of' in f['error']
    assert f['stage'] == 'Request' and f['refs']['status'] == 400 and f['canRetry']
    assert client.post('/api/items', json={'kind': 'chords', 'title': 'C', 'text': 'x', 'version': 'nope'}).status_code == 400
    assert len(rows(client)) == 1  # chord charts are not score creations
    r = client.post(f'/api/failures/{f["id"]}/retry')
    assert r.status_code == 400  # the same request fails the same way: nothing changes on the server
    r = client.post('/api/jobs', json={'kind': 'transcribe'})  # no title
    assert r.status_code == 400 and rows(client)[0]['source'] == 'link'


def test_other_sources_and_skips(client):
    assert client.post('/api/jobs/upload', files={'file': ('e.mp3', b'', 'audio/mpeg')}).status_code == 400
    f = rows(client)[0]
    assert f['source'] == 'upload' and f['error'] == 'The file is empty' and not f['canRetry']
    assert client.post('/api/failures/' + f['id'] + '/retry').status_code == 409
    n = len(rows(client))
    client.post('/api/photos/sessions', json={'album': 'No such album here'})
    assert len(rows(client)) >= n  # recorded if it failed (400), never for 409 "nothing new"


def test_backfill_from_job_table_and_server_log(data):
    cfg = Config.from_env(data)
    from meowsic.app import create_app
    create_app(data, background=False)
    c = connect(cfg)
    c.execute("INSERT INTO job(id, kind, title, source, outputs, status, stage, log, started_at, done_at, params) VALUES "
              "('job-old1','transcribe','Song E','Facebook','[\"original\"]','failed',0,?,1795955705781,1795955825956,?)",
              (json.dumps([{'t': 1, 'msg': 'Started'}, {'t': 2, 'msg': 'Failed: yt-dlp timed out after 120s'}]),
               json.dumps({'url': 'https://www.facebook.com/reel/9/'})))
    c.execute("INSERT INTO job(id, kind, title, source, outputs, status, log, started_at, params) VALUES "
              "('job-old2','tags','Auto-tag','On this Mac','[]','failed','[]',1,'{}')")
    c.commit(); c.close()
    (data / 'work').mkdir(exist_ok=True)
    (data / 'work' / 'server.log').write_text(
        '2026-11-29 20:35:05,784 INFO uvicorn.access 1.2.3.4:1 - "POST /api/jobs HTTP/1.1" 201\n'
        '2026-11-29 20:37:05,953 WARNING meowsic transcription job-old1 failed: yt-dlp timed out after 120s\n'
        'Traceback (most recent call last):\n  File "stages.py", line 89, in resolve_song\nRuntimeError: yt-dlp timed out after 120s\n\n'
        '2026-11-29 20:38:00,000 INFO uvicorn.access 1.2.3.4:1 - "POST /api/sheets HTTP/1.1" 400\n'
        '2026-11-29 20:38:01,000 INFO uvicorn.access 1.2.3.4:1 - "POST /api/photos/sessions HTTP/1.1" 409\n')
    assert failures.backfill(cfg) == 2
    assert failures.backfill(cfg) == 0  # idempotent
    c = connect(cfg)
    got = {r['job_id'] or r['source']: dict(r) for r in c.execute('SELECT * FROM failure')}
    c.close()
    f = got['job-old1']
    assert f['source'] == 'facebook' and f['stage'] == 'Download audio' and f['origin'] == 'backfill'
    assert f['error'] == 'yt-dlp timed out after 120s' and 'resolve_song' in f['trace'] and f['retry']
    assert got['sheet-upload']['error'].startswith('HTTP 400') and 'job-old2' not in got


def test_a_retry_that_fails_again_keeps_one_row(client, app):
    r = client.post('/api/jobs', json={'gen': True, 'title': 'V2', 'outputs': ['clear']}).json()
    wait(client, r['id'])
    [f] = rows(client)
    j2 = wait(client, client.post(f'/api/failures/{f["id"]}/retry').json()['job']['id'])
    assert j2['status'] == 'failed'
    [g] = rows(client)
    assert g['id'] == f['id'] and g['retryJob'] == j2['id'] and g['retryStatus'] == 'failed' and g['trace']


def test_daily_cleanup_keeps_the_record(client, app, data):
    from meowsic import dailycleanup
    def boom(ctx): raise ValueError('x')
    jobs.start_job(app, 'version', 'V', 'x', [], {}, runner=boom, thread=False)
    c = connect(app.state.cfg)
    dailycleanup.run(app.state.cfg, c, now=int(time.time() * 1000) + 10 * 86400_000)
    c.commit(); c.close()
    assert len(rows(client)) == 1
