// Failed jobs (left bar Developer → Failed jobs, iPhone More → Failed jobs, #/failed): every score transcription or
// creation that failed, from any source (link, audio file, sheet photo, Photos album, sheet upload, AI score),
// newest first, kept for good on the Mac (server/meowsic/failures.py). Each row: time, source, what was asked
// for; open: the stage, the error, the ids, the traceback (folded) and Retry where it can run again.
import { store } from '../store.js';
import { $, esc, toast } from '../ui.js';

const SOURCE = { youtube: 'YouTube', facebook: 'Facebook', link: 'Link', upload: 'Audio file', sheet: 'Sheet photo', photos: 'Photos album',
  'sheet-upload': 'Sheet upload', 'ai-score': 'AI score', version: 'Version', lyrics: 'Lyrics', sing: 'Singing', other: 'Other' };
const RETRY = { queued: 'Retry queued', running: 'Retry running', done: 'Retried — done', failed: 'Retried — failed again', cancelled: 'Retry cancelled' };
const fmt = (t) => new Date(t).toLocaleString(undefined, { day: 'numeric', month: 'short', ...(new Date(t).getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}), hour: '2-digit', minute: '2-digit' });

export function failedView(main) {
  let rows = [], total = 0, gone = false, timer = 0;
  const open = new Set();
  main.innerHTML = `<header class="top"><h1>Failed jobs</h1></header>
    <div class="pad narrow fb">
      <h2 class="fb-h">Failed transcriptions and new scores <small class="muted" id="fj-count"></small></h2>
      <div id="fj-list" class="fb-list"></div>
    </div>`;
  const list = $('#fj-list', main);

  const ids = (f) => {
    const r = f.refs || {}, out = [];
    if (f.jobId) out.push(`Job ${esc(f.jobId)}`);
    if (r.url) out.push(`<a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.url)}</a>`);
    if (r.file) out.push(esc(r.file));
    for (const k of ['fromItemId', 'sheetId', 'id']) if (r[k]) out.push(`<a href="#/item/${encodeURIComponent(r[k])}">${esc(r[k])}</a>`);
    if (r.path) out.push(`${esc(r.path)}${r.status ? ' → ' + esc(r.status) : ''}`);
    return out.join(' · ');
  };

  const draw = () => {
    if (gone) return;
    $('#fj-count', main).textContent = total ? `· ${total}` : '';
    if (store.mode !== 'server') { list.innerHTML = '<p class="muted fb-empty">Needs the Mac.</p>'; return; }
    list.innerHTML = rows.map((f) => `<details class="fb-item fj-item" data-id="${esc(f.id)}"${open.has(f.id) ? ' open' : ''}>
        <summary><span class="fb-when">${esc(fmt(f.at))}</span><span class="fb-st">${esc(SOURCE[f.source] || f.source)}</span>
          <span class="fb-first">${esc(f.name || f.refs?.url || f.refs?.file || 'Untitled')}</span></summary>
        <div class="fb-body">
          <p class="fj-err"><b>${esc(f.stage || 'Failed')}:</b> ${esc(f.error)}</p>
          <p class="muted small fb-meta">${ids(f)}${f.origin === 'backfill' ? ' · from the old log' : ''}</p>
          ${f.retryJob ? `<p class="muted small">${esc(RETRY[f.retryStatus] || 'Retried')}${f.retriedAt ? ' ' + esc(fmt(f.retriedAt)) : ''}</p>` : ''}
          ${f.trace ? `<details class="fj-trace"><summary class="muted small">Traceback</summary><pre>${esc(f.trace)}</pre></details>` : ''}
          ${f.canRetry ? `<div class="fb-acts"><button class="primary" data-a="retry"${['queued', 'running'].includes(f.retryStatus) ? ' disabled' : ''}>Retry</button></div>` : ''}
        </div></details>`).join('') || '<p class="muted fb-empty">No failed jobs.</p>';
  };

  const load = async () => {
    clearTimeout(timer);
    if (store.mode !== 'server') return draw();
    try {
      const r = await fetch('/api/failures', { cache: 'no-store' });
      if (r.ok && !r.headers.get('X-Meowsic-Offline')) { const j = await r.json(); rows = j.rows; total = j.total; }
    } catch {}
    draw();
    if (!gone && rows.some((f) => ['queued', 'running'].includes(f.retryStatus))) timer = setTimeout(load, 4000); // show how the retry ends
  };

  list.addEventListener('toggle', (e) => { const d = e.target; if (d.matches?.('details.fj-item')) d.open ? open.add(d.dataset.id) : open.delete(d.dataset.id); }, true);
  list.onclick = async (e) => {
    const b = e.target.closest('[data-a="retry"]');
    if (!b) return;
    const id = b.closest('[data-id]').dataset.id;
    b.disabled = true;
    try {
      const r = await fetch(`/api/failures/${encodeURIComponent(id)}/retry`, { method: 'POST' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { toast(j.detail || `Retry failed (${r.status})`); b.disabled = false; return load(); }
      toast(j.job ? 'Retrying — see Activities' : 'Done');
      if (j.job && store.refreshJobs) store.refreshJobs();
    } catch { toast('Can’t reach the Mac'); b.disabled = false; }
    load();
  };

  const back = () => load();
  addEventListener('meowsic-reconnected', back);
  const offConn = store.onConn(() => load());
  load();
  return () => { gone = true; clearTimeout(timer); removeEventListener('meowsic-reconnected', back); offConn(); };
}
