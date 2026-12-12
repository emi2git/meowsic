"""Lyrics by hand: the endpoints (lyrics_api.py) (used by Claude / scripts; the app's ⋯ entry is gone) and set_lyrics, the words step of Edit notes → Lyrics (web/js/views/lyricmode.js).

GET  /api/items/{id}/lyrics?line=           the melody lines of the score (part / staff / voice), the chosen line's
                                            notes and bars, and the words already under them, per verse
POST /api/items/{id}/lyrics/sheet           {sheetId, line}: the words of a sheet (OMR, lyricsfit.read_sheet, cached)
                                            lined up with this score's notes (lyricsfit.place). Reading takes a while:
                                            the first call starts it, later calls return {status, progress} until done
POST /api/items/{id}/lyrics/preview         {line, verse, notes, holds} -> the MusicXML with those words (nothing saved)
POST /api/items/{id}/lyrics                 {line, verse, notes, holds, mode: 'this'|'new'} -> saved

notes = [{ref, text, syllabic}] (ref = the note's index among the part's <note> elements, as GET gives it);
holds = [ref, …]: notes that carry on the syllable before them (melisma; that syllable gets <extend/>).
Saving into this score keeps the MusicXML it replaces in items/<folder>/.history/lyrics-<ms>-<name> and logs an
Activities row ('musicxml' step) whose Undo puts it back; "Save as new score" makes a new entry in the same group
(Undo moves it to the Trash). Nothing in .history is ever removed.
"""
import hashlib
import xml.etree.ElementTree as ET

from .errors import HTTPException
from . import lyricsfit as lf

SYLLABIC = ('single', 'begin', 'middle', 'end')
TAG = lf.TAG  # "Lyrics added"


# ---------- reading ----------

def _parse(text: str):
    return ET.fromstring(text.encode('utf-8'))


def _head(text: str) -> str:
    i = text.find('<score-partwise')
    return text[:i] if i > 0 else '<?xml version="1.0" encoding="UTF-8"?>\n'


def _staff(e): return (e.findtext('staff') or '1').strip()
def _voice(e): return (e.findtext('voice') or '1').strip()


def lines_of(root):
    """Every melody line a score has: [{key, part, staff, voice, label, notes, lyrics}]. voice 'top' = the highest
    note at each onset of the staff (all its voices); a staff with more than one voice also lists each voice."""
    names = {sp.get('id'): (sp.findtext('part-name') or '').strip() for sp in root.iter('score-part')}
    out = []
    for p in root.findall('part'):
        pid = p.get('id') or ''
        staves, voices, lyr = {}, {}, {}
        for e in p.iter('note'):
            if e.find('pitch') is None or e.find('grace') is not None: continue
            s, v = _staff(e), _voice(e)
            staves[s] = staves.get(s, 0) + 1
            voices.setdefault(s, {})[v] = voices.get(s, {}).get(v, 0) + 1
            if e.find('lyric') is not None:
                lyr[(s, 'top')] = lyr.get((s, 'top'), 0) + 1
                lyr[(s, v)] = lyr.get((s, v), 0) + 1
        many = len(staves) > 1
        pname = names.get(pid) or pid or 'Part'
        for s in sorted(staves, key=lambda x: (len(x), x)):
            sname = pname + ((' · upper staff' if s == '1' else ' · lower staff' if s == '2' and len(staves) == 2 else f' · staff {s}') if many else '')
            vs = voices.get(s, {})
            out.append({'key': f'{pid}/{s}/top', 'part': pid, 'staff': s, 'voice': 'top', 'label': sname + (' · top notes' if len(vs) > 1 else ''),
                        'notes': staves[s], 'lyrics': lyr.get((s, 'top'), 0)})
            if len(vs) > 1:
                for v in sorted(vs, key=lambda x: (len(x), x)):
                    out.append({'key': f'{pid}/{s}/{v}', 'part': pid, 'staff': s, 'voice': v, 'label': f'{sname} · voice {v}', 'notes': vs[v], 'lyrics': lyr.get((s, v), 0)})
    return out


def default_line(root, lines):
    """The line with the most words already; else the part named Voice / Melody…, else the first part's top staff."""
    if not lines: return None
    best = max(lines, key=lambda l: (l['lyrics'], l['voice'] == 'top'))
    if best['lyrics']: return best['key']
    part, _ = lf._melody_part(root)
    pid = part.get('id') if part is not None else None
    return next((l['key'] for l in lines if l['part'] == pid and l['voice'] == 'top'), lines[0]['key'])


def _line(root, key):
    lines = lines_of(root)
    if not lines: raise HTTPException(400, 'This score has no notes to put words under')
    key = key or default_line(root, lines)
    line = next((l for l in lines if l['key'] == key), None)
    if not line: raise HTTPException(400, 'No such melody line in this score')
    part = next(p for p in root.findall('part') if (p.get('id') or '') == line['part'])
    return line, part, lines


def _in_line(e, line):
    return _staff(e) == line['staff'] and (line['voice'] == 'top' or _voice(e) == line['voice'])


def read_line(part, line):
    """The line's notes (ties joined, the top note of a chord), its bars, and every <note> of the part by index."""
    raw, start, div, bars = [], 0.0, 1, []
    all_notes = list(part.iter('note'))
    ref = {id(e): k for k, e in enumerate(all_notes)}
    for bi, meas in enumerate(part.findall('measure')):
        t = last = longest = 0.0
        for e in meas:
            if e.tag == 'attributes' and e.find('divisions') is not None:
                div = int(float(e.findtext('divisions')))
            elif e.tag == 'backup':
                t -= float(e.findtext('duration') or 0) / div
            elif e.tag == 'forward':
                t += float(e.findtext('duration') or 0) / div
                longest = max(longest, t)
            elif e.tag == 'note':
                if e.find('grace') is not None or e.find('cue') is not None: continue
                d = float(e.findtext('duration') or 0) / div
                chord = e.find('chord') is not None
                at = last if chord else t
                if not chord:
                    last, t = t, t + d
                    longest = max(longest, t)
                if not _in_line(e, line): continue
                m = lf._midi(e)
                if m is None or d <= 0: continue
                raw.append([start + at, start + at + d, m, e, bi, any(x.get('type') == 'stop' for x in e.findall('tie'))])
        bars.append({'i': bi, 'number': meas.get('number', str(bi + 1)), 'start': round(start, 4), 'len': round(longest, 4)})
        start += longest
    raw.sort(key=lambda r: (r[0], -r[2]))
    notes, open_ = [], {}
    for on, end, m, e, bi, tied in raw:
        prev = open_.get(m)
        if tied and prev is not None and abs(prev[1] - on) < 0.05:
            prev[1] = end
            continue
        r = [on, end, m, e, bi]
        open_[m] = r
        notes.append(r)
    by = {}
    for r in notes: by.setdefault(round(r[0], 4), []).append(r)
    out, sounding = [], []
    for on in sorted(by):
        grp = sorted(by[on], key=lambda r: -r[2])
        top = grp[0]
        sounding = [r for r in sounding if r[1] > on + lf.EPS]
        if any(r[2] > top[2] for r in sounding):
            sounding += grp
            continue
        sounding += grp
        out.append({'on': on, 'end': top[1], 'midi': top[2], 'el': top[3], 'els': [r[3] for r in grp], 'bar': top[4]})
    for a, b in zip(out, out[1:]): a['end'] = min(a['end'], b['on'])
    return out, bars, ref


def _lyrics_on(els):
    """{verse: {text, syllabic, extend}} of a note (the first lyric of each verse number on any of its elements)."""
    out = {}
    for e in els:
        for ly in e.findall('lyric'):
            v = (ly.get('number') or '1').strip()
            text = ''.join(x.text or '' for x in ly.findall('text')).strip()
            ext = ly.find('extend') is not None
            if v in out: continue
            if not text and not ext: continue
            out[v] = {'text': text, 'syllabic': (ly.findtext('syllabic') or 'single').strip() if text else '', 'extend': ext}
    return out


def _vkey(v):
    try: return (0, int(v))
    except ValueError: return (1, v)


def melody(text: str, key=None) -> dict:
    root = _parse(text)
    line, part, lines = _line(root, key)
    notes, bars, ref = read_line(part, line)
    out, verses = [], set()
    for n in notes:
        e = n['el']
        ly = _lyrics_on(n['els'])
        verses.update(ly)
        p = e.find('pitch')
        alter = round(float(p.findtext('alter') or 0))
        out.append({'ref': ref[id(e)], 'bar': n['bar'], 'on': round(n['on'], 4), 'dur': round(n['end'] - n['on'], 4), 'midi': n['midi'],
                    'name': p.findtext('step').strip() + {1: '♯', -1: '♭', 2: '𝄪', -2: '𝄫'}.get(alter, '') + p.findtext('octave').strip(),
                    'type': (e.findtext('type') or '').strip(), 'dots': len(e.findall('dot')), 'lyrics': ly})
    return {'line': line['key'], 'lines': [{k: l[k] for k in ('key', 'label', 'notes', 'lyrics')} for l in lines],
            'verses': sorted(verses, key=_vkey) or ['1'], 'notes': out, 'bars': bars, 'sha': sha(text)}


def sha(text: str) -> str:
    return hashlib.sha256(text.encode('utf-8')).hexdigest()[:16]


# ---------- writing ----------

def _insert(note_el, ly, verse):
    kids = list(note_el)
    after = [k for k, c in enumerate(kids) if c.tag == 'lyric' and _vkey((c.get('number') or '1').strip()) < _vkey(verse)]
    before = [k for k, c in enumerate(kids) if c.tag == 'lyric' and _vkey((c.get('number') or '1').strip()) > _vkey(verse)]
    if after: at = after[-1] + 1
    elif before: at = before[0]
    else: at = next((k for k, c in enumerate(kids) if c.tag in ('play', 'listen')), len(kids))
    note_el.insert(at, ly)


def apply(text: str, key, verse, notes, holds=()) -> str:
    """The MusicXML text with verse `verse` of line `key` replaced by `notes` (+ melisma holds)."""
    verse = '1' if verse in (None, '') else str(verse).strip()
    if not verse.isdigit() or not 1 <= int(verse) <= 12: raise HTTPException(400, 'Verse must be 1–12')
    root = _parse(text)
    line, part, _ = _line(root, key)
    mel, _, ref = read_line(part, line)
    by_ref = {ref[id(n['el'])]: k for k, n in enumerate(mel)}
    all_notes = list(part.iter('note'))
    want = {}
    for n in notes or []:
        try: r = int(n.get('ref'))
        except (TypeError, ValueError): raise HTTPException(400, 'Each syllable needs the ref of its note')
        if r not in by_ref: raise HTTPException(400, f'Note {r} is not in this melody line')
        t = str(n.get('text') or '').strip()
        if not t: raise HTTPException(400, 'A syllable has no text')
        s = n.get('syllabic') or 'single'
        if s not in SYLLABIC: raise HTTPException(400, f'syllabic must be one of {", ".join(SYLLABIC)}')
        if r in want: raise HTTPException(400, f'Two syllables on note {r}')
        want[r] = (t, s)
    held = set()
    for h in holds or []:
        try: held.add(by_ref[int(h)])
        except (TypeError, ValueError, KeyError): raise HTTPException(400, f'Hold on a note that is not in this line: {h}')
    # out with this verse's words on the line (and the "check lyrics" marks of an automatic fit: looked at now)
    for e in all_notes:
        if not _in_line(e, line): continue
        for ly in e.findall('lyric'):
            if (ly.get('number') or '1').strip() == verse: e.remove(ly)
    for m in part.findall('measure'):
        for d in [d for d in m.findall('direction') if any((w.text or '') == lf.CHECK for w in d.iter('words'))]:
            m.remove(d)
    for r, (t, s) in want.items():
        k = by_ref[r]
        ly = ET.Element('lyric', {'number': verse})
        ET.SubElement(ly, 'syllabic').text = s
        ET.SubElement(ly, 'text').text = t
        if k + 1 in held and s in ('single', 'end'): ET.SubElement(ly, 'extend')
        _insert(all_notes[r], ly, verse)
    return _head(text) + ET.tostring(root, encoding='unicode')


def set_lyrics(text: str, op: dict) -> str:
    """Edit notes → Lyrics (web/js/views/lyricmode.js): one step of its ops,
    {op: 'lyrics', staff, verse, notes: [{ref, text, syllabic, extend?}]}. Verse `verse` on staff `staff` of the part
    Edit notes edits (staffmove.edit_part) becomes exactly `notes` (refs as staffmove.notes gives them); a note left
    out has no words in that verse. Only <lyric> elements change (and the "check lyrics" marks of the bars written):
    notes, ties, slurs and chords stay as they are."""
    from .staffmove import edit_part
    verse = '1' if op.get('verse') in (None, '') else str(op['verse']).strip()
    if not verse.isdigit() or not 1 <= int(verse) <= 12: raise HTTPException(400, 'Verse must be 1–12')
    staff = str(op.get('staff') or '1').strip()
    root = _parse(text)
    _, part, _ = edit_part(root)
    if part is None: raise HTTPException(400, 'This score has no notes')
    all_notes = list(part.iter('note'))
    want = {}
    for x in op.get('notes') or []:
        try: r = int(x.get('ref'))
        except (TypeError, ValueError, AttributeError): raise HTTPException(400, 'Each syllable needs the ref of its note')
        if not 0 <= r < len(all_notes): raise HTTPException(400, f'No note {r} in this score')
        e = all_notes[r]
        if e.find('pitch') is None or e.find('grace') is not None: raise HTTPException(400, f'Note {r} is a rest or a grace note')
        if _staff(e) != staff: raise HTTPException(400, f'Note {r} is not on staff {staff}')
        t = str(x.get('text') or '').strip()
        if not t: raise HTTPException(400, 'A syllable has no text')
        s = x.get('syllabic') or 'single'
        if s not in SYLLABIC: raise HTTPException(400, f'syllabic must be one of {", ".join(SYLLABIC)}')
        if r in want: raise HTTPException(400, f'Two syllables on note {r}')
        want[r] = (t, s, bool(x.get('extend')))
    for e in all_notes:
        if _staff(e) != staff: continue
        for ly in e.findall('lyric'):
            if (ly.get('number') or '1').strip() == verse: e.remove(ly)
    for r, (t, s, ext) in want.items():
        ly = ET.Element('lyric', {'number': verse})
        ET.SubElement(ly, 'syllabic').text = s
        ET.SubElement(ly, 'text').text = t
        if ext: ET.SubElement(ly, 'extend')
        _insert(all_notes[r], ly, verse)
    got = {id(all_notes[r]) for r in want}
    for m in part.findall('measure'):
        if not any(id(e) in got for e in m.iter('note')): continue
        for d in [d for d in m.findall('direction') if any((w.text or '') == lf.CHECK for w in d.iter('words'))]:
            m.remove(d)
    return _head(text) + ET.tostring(root, encoding='unicode')


def _verses(body):
    """{verse: {notes, holds}} of a request: `verses` (several at once) or one `verse` + `notes` + `holds`."""
    vs = body.get('verses')
    if isinstance(vs, dict) and vs: return {str(k): v or {} for k, v in vs.items()}
    v = '1' if body.get('verse') in (None, '') else str(body['verse']).strip()
    return {v: {'notes': body.get('notes'), 'holds': body.get('holds')}}


def apply_body(text, body):
    vs = _verses(body)
    for v, x in vs.items(): text = apply(text, body.get('line'), v, x.get('notes'), x.get('holds'))
    return text, vs


def sheet_fit(score_text, sheet_text, key):
    """The sheet's syllables on this line's notes: {assign: [{ref, text, syllabic, sure}], unplaced: [{text, syllabic, after}]}.
    `after` = the ref of the placed syllable it follows (None: before the first)."""
    root = _parse(score_text)
    line, part, _ = _line(root, key)
    mel, _, ref = read_line(part, line)
    T = [lf.Note(n['on'], n['end'] - n['on'], n['midi'], '', [n['el']]) for n in mel]
    S = lf.read_tune(_parse(sheet_text), lyrics=True)
    if not any(s.text for s in S): raise HTTPException(422, 'No words were found on that sheet')
    placed, info = lf.place(S, T)
    done = {i for i, _, _ in placed}
    of = {i: j for i, j, _ in placed}
    assign = [{'ref': ref[id(mel[j]['el'])], 'text': S[i].text, 'syllabic': S[i].syllabic or 'single', 'sure': bool(sure)} for i, j, sure in placed]
    unplaced, last = [], None
    for i, s in enumerate(S):
        if not s.text: continue
        if i in done: last = ref[id(mel[of[i]]['el'])]; continue
        unplaced.append({'text': s.text, 'syllabic': s.syllabic or 'single', 'after': last})
    return {'assign': assign, 'unplaced': unplaced, 'syllables': sum(1 for s in S if s.text), 'shift': info.get('shift', 0)}


# the endpoints are in lyrics_api.py (this module stays pure for the browser engine); old names still resolve here
_API = {'router', 'get_lyrics', 'preview', 'save', 'keep', 'undo_musicxml', 'from_sheet', '_xml_path', '_count', '_reads', '_lock', '_read_bg'}


def __getattr__(name):
    if name in _API:
        from . import lyrics_api
        return getattr(lyrics_api, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
