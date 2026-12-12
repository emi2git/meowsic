"""rebase(): at Save, when the score changed since the editor opened it, the user's ops (made on `base`) are
replayed on the CURRENT text (editsafe.py, point 3). Pure (text in, text out): the Mac's save
(editnotes_api.save) and the browser engine (web/js/engine/, after a 412 from the cloud store) both run it.
"""
import json
import re
import xml.etree.ElementTree as ET

from .errors import HTTPException


# ---------- rebase: the user's ops on top of the current file ----------

LOCAL = {'move', 'pitch', 'fill', 'delete', 'add', 'set', 'respell', 'accidental', 'courtesy', 'tie', 'slur', 'unslur', 'len',
         'restdel', 'shift', 'chord', 'unmark', 'alt', 'fillbar', 'clearbar', 'addhand', 'bartime'}


def _kind(op): return op.get('op') or ('move' if 'to' in op else '')


def _bars(text):
    """Per bar of the edit part: (signature, [refs in order]); signature = its notes (no refs, no words), its
    attributes and its chord names."""
    from .staffmove import edit_part, notes
    root = ET.fromstring(text.encode('utf-8'))
    _, part, _ = edit_part(root)
    if part is None: return [], {}
    ms = part.findall('measure')
    per = [[] for _ in ms]
    where = {}
    for n in notes(root):
        if n['bar'] >= len(per): continue
        where[n['ref']] = (n['bar'], len(per[n['bar']]))
        per[n['bar']].append(n)
    out = []
    for m, ns in zip(ms, per):
        extra = ''.join(ET.tostring(e, encoding='unicode') for e in m if e.tag in ('attributes', 'harmony', 'barline'))
        sig = (tuple((n['on'], n['dur'], n['staff'], n['midi'], n['voice'], bool(n.get('rest')), bool(n.get('tie')), bool(n.get('slur'))) for n in ns),
               re.sub(r'\s+', '', extra))
        out.append((sig, [n['ref'] for n in ns]))
    return out, where


def _words(text, op):
    """A lyrics op's verse on its staff: [(ref order, text)] — compared whole before a verse is written again."""
    root = ET.fromstring(text.encode('utf-8'))
    from .staffmove import edit_part
    _, part, _ = edit_part(root)
    verse, staff = str(op.get('verse') or '1'), str(op.get('staff') or '1')
    out = []
    for i, n in enumerate(part.iter('note') if part is not None else []):
        if (n.findtext('staff') or '1').strip() != staff: continue
        for ly in n.findall('lyric'):
            if (ly.get('number') or '1') == verse: out.append((len(out), ly.findtext('text') or '', ly.findtext('syllabic') or ''))
    return out


def _op_bars(op, where):
    """The bars an op touches (0-based), or None: the whole score."""
    if _kind(op) not in LOCAL or (_kind(op) == 'restdel' and op.get('how') == 'ripple'): return None
    bs = set()
    for r in op.get('refs') or []:
        if r not in where: return None
        bs.add(where[r][0])
    for k in ('bar',):
        if isinstance(op.get(k), int): bs.add(op[k])
    for b in op.get('bars') or []:
        if isinstance(b, int): bs.add(b)
    if not bs: return None
    return bs | {max(bs) + 1}  # ties, a longer rest, a bar's own time: the next bar may change too


def _map_refs(op, rmap):
    o = json.loads(json.dumps(op))
    if 'refs' in o: o['refs'] = [rmap[r] for r in o['refs']]
    if isinstance(o.get('notes'), list):
        for x in o['notes']:
            if isinstance(x, dict) and 'ref' in x: x['ref'] = rmap[int(x['ref'])]
    return o


def rebase(base, cur, ops):
    """Replay ops (made on `base`) on `cur`. -> (merged text, applied: [op index], failed: [(op index, why)])."""
    from .staffmove import edit_ex
    b, t, applied, failed = base, cur, [], []
    for i, op in enumerate(ops):
        try: b_next = edit_ex(b, op)[0]
        except HTTPException as e: failed.append((i, str(e.detail))); continue  # it didn't work on the base either
        try:
            bb, bw = _bars(b)
            tb, tw = _bars(t)
            want = _op_bars(op, bw)
            span = range(len(bb)) if want is None else sorted(x for x in want if x < len(bb))
            if want is None and len(bb) != len(tb): raise ValueError('the bars changed')
            rmap = {}
            for k in span:
                if k >= len(tb) or bb[k][0] != tb[k][0]: raise ValueError(f'bar {k + 1} changed')
                rmap.update(zip(bb[k][1], tb[k][1]))
            if _kind(op) == 'lyrics' and _words(b, op) != _words(t, op): raise ValueError('the words changed')
            t = edit_ex(t, _map_refs(op, rmap))[0]
            applied.append(i)
        except (ValueError, KeyError, TypeError, HTTPException) as e:
            failed.append((i, getattr(e, 'detail', None) or str(e)))
        b = b_next
    return t, applied, failed
