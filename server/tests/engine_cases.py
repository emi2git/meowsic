"""Cases for the browser engine's parity test (tests/engine/parity.mjs): every Edit notes op (and the other engine
functions) on synthetic scores, answered by CPython here. parity.mjs runs the same calls in Pyodide (Node) and checks
the answers are byte-identical. Only synthetic scores (built here, or tests/fixtures/lead-sheet.musicxml, our own tune).

  python tests/engine_cases.py OUT.json      write {cases: [{name, fn, args, expect}]} (expect = engine.call's JSON)
"""
import json
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from meowsic import engine, staffmove as sm  # noqa: E402
from test_staffmove import CHECK, ev, score  # noqa: E402

LEAD = (Path(__file__).with_name('fixtures') / 'lead-sheet.musicxml').read_text(encoding='utf-8')

RH = [[ev('C5+E5', 1), ev('D5', 1), ev('E5', 2)], [ev('G5', 1), ev('F5', 1), ev('E5', 1), ev('D5', 1)],
      [ev('C5', 1), ev('R', 1), ev('E5', 0.5), ev('F#5', 0.5), ev('G5', 1)], [ev('A5', 1), ev('A5', 1), ev('R', 2)]]
LH = [[ev('C3', 2, 2), ev('G3', 2, 2)], [ev('B2+D3', 4, 2)], [ev('A2', 2, 2), ev('R', 2, 2)], [ev('F2', 4, 2)]]
PEDAL = '<direction placement="below"><direction-type><pedal type="start" line="no"/></direction-type><staff>2</staff></direction>'
PIANO = score(RH, LH).replace('<measure number="2">', '<measure number="2">' + PEDAL)
CHECKED = score(RH, LH).replace('<part-list>', CHECK.format('1 2'))


def two_parts():
    """A voice part + a piano part (multipart.py)."""
    pno = score(RH, LH)
    pno_part = pno[pno.index('<part id="P1">'):pno.index('</score-partwise>')].replace('id="P1"', 'id="P2"')
    voice = ''.join(f'<measure number="{i + 1}">' + ('<attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time>'
                                                     '<clef><sign>G</sign><line>2</line></clef></attributes>' if i == 0 else '')
                    + ev('G4', 2) + ev('A4', 2) + '</measure>' for i in range(4))
    return ('<?xml version="1.0" encoding="UTF-8"?>\n<score-partwise version="4.0"><part-list>'
            '<score-part id="P1"><part-name>Voice</part-name></score-part><score-part id="P2"><part-name>Piano</part-name></score-part></part-list>'
            f'<part id="P1">{voice}</part>{pno_part}</score-partwise>')


TWO = two_parts()
SHORT = ('<?xml version="1.0" encoding="UTF-8"?>\n<score-partwise version="4.0"><part-list><score-part id="P1"><part-name>Melody</part-name></score-part></part-list>'
         '<part id="P1"><measure number="1"><attributes><divisions>4</divisions><time><beats>4</beats><beat-type>4</beat-type></time>'
         '<clef><sign>G</sign><line>2</line></clef></attributes>' + ev('C5', 4) + '</measure><measure number="2">' + ev('D5', 1) * 3
         + '</measure><measure number="3">' + ev('E5', 4) + '</measure></part></score-partwise>')  # bar 2 is short


def ns(xml):
    return sm.notes(ET.fromstring(xml.encode('utf-8')))


def pick(xml, pred, k=1):
    return [n['ref'] for n in ns(xml) if pred(n)][:k]


def note(bar, staff=1, i=0):
    return lambda n: not n.get('rest') and n['bar'] == bar and n['staff'] == staff


def rest(bar, staff=1):
    return lambda n: n.get('rest') and n['bar'] == bar and n['staff'] == staff


def ops_for(x):
    """[(name, op or [ops])] — one of each Edit notes op, made on score x (a list: an op after the ones it needs)."""
    first = pick(x, note(0))
    two = pick(x, lambda n: not n.get('rest') and n['bar'] == 1 and n['staff'] == 1, 2)
    alt = '<measure number="9">' + ev('A5', 4) + '<backup><duration>16</duration></backup>' + ev('A3', 4, 2) + '</measure>'
    return [
        ('move', {'op': 'move', 'refs': pick(x, note(1)), 'to': 2}),
        ('pitch', {'op': 'pitch', 'refs': first, 'by': 3}),
        ('len-longer', {'op': 'len', 'refs': pick(x, note(1)), 'q': 2}),
        ('len-shorter', {'op': 'len', 'refs': pick(x, note(0, 2)), 'q': 1}),
        ('len-rest-pull', {'op': 'len', 'refs': pick(x, rest(2)), 'q': 0.5, 'pull': True}),
        ('fill', {'op': 'fill', 'refs': pick(x, note(2))}),
        ('restdel-close', {'op': 'restdel', 'refs': pick(x, rest(2))}),
        ('restdel-fill', {'op': 'restdel', 'refs': pick(x, rest(2)), 'how': 'fill'}),
        ('restdel-ripple', {'op': 'restdel', 'refs': pick(x, rest(2)), 'how': 'ripple'}),
        ('delbar', {'op': 'delbar', 'bar': 1}),
        ('delete', {'op': 'delete', 'refs': first}),
        ('add', {'op': 'add', 'refs': first, 'by': 4}),
        ('add-on-rest', {'op': 'add', 'refs': pick(x, rest(2)), 'midi': 72}),
        ('tie', {'op': 'tie', 'refs': pick(x, note(3))}),
        ('slur', {'op': 'slur', 'refs': two}),
        ('slur-next', {'op': 'slur', 'refs': first, 'next': True}),
        ('set', {'op': 'set', 'refs': first, 'midis': [60, 64, 67]}),
        ('shift', {'op': 'shift', 'refs': pick(x, note(2)), 'bar': 2, 'on': 1}),
        ('even', {'op': 'even', 'refs': pick(x, lambda n: n['bar'] == 0 and n['staff'] == 1 and n['on'] >= 1, 2)}),
        ('ottava', {'op': 'ottava', 'staff': 1, 'from_bar': 0, 'to_bar': 1, 'shift': 8}),
        ('unpedal', {'op': 'unpedal'}),
        ('tempo', {'op': 'tempo', 'bar': 0, 'bpm': 96}),
        ('rescale-half', {'op': 'rescale', 'from': 0, 'to': 3, 'factor': 0.5}),
        ('rescale-double', {'op': 'rescale', 'from': 0, 'to': 1, 'factor': 2}),
        ('lyrics', {'op': 'lyrics', 'staff': 1, 'verse': 1, 'notes': [{'ref': r, 'text': 'la', 'syllabic': 'single'} for r in pick(x, lambda n: not n.get('rest') and n['staff'] == 1, 6)]}),
        ('chord', {'op': 'chord', 'bar': 0, 'on': 0, 'text': 'Am7'}),
        ('movechords', [{'op': 'chord', 'bar': 0, 'on': 0, 'text': 'C', 'part': 'P2'}, {'op': 'movechords', 'from': 2, 'to': 1}]),
        ('realize', [{'op': 'chord', 'bar': 0, 'on': 0, 'text': 'C'}, {'op': 'chord', 'bar': 1, 'on': 0, 'text': 'G7'}, {'op': 'realize', 'pattern': 'block'}]),
        ('insbar', {'op': 'insbar', 'bar': 1, 'after': True}),
        ('addstaff', {'op': 'addstaff', 'at': 1, 'clef': 'bass'}),
        ('delstaff', {'op': 'delstaff', 'staff': 1}),
        ('clearbar', {'op': 'clearbar', 'bar': 1, 'staff': 1}),
        ('addhand', {'op': 'addhand', 'bar': 1, 'staff': 2}),
        ('pickup', {'op': 'pickup', 'beats': 2}),
        ('keysig', {'op': 'keysig', 'bar': 2, 'fifths': -3}),
        ('timesig', {'op': 'timesig', 'bar': 2, 'beats': 3, 'beatType': 4}),
        ('repeat', {'op': 'repeat', 'bar': 1, 'kind': 'end'}),
        ('ending', {'op': 'ending', 'bars': [2, 3], 'number': '1'}),
        ('clef', {'op': 'clef', 'bar': 0, 'until': 3, 'staff': 2, 'clef': 'treble'}),
        ('clear', {'op': 'clear', 'start': [0, 0], 'end': [1, 0], 'staves': [1, 1]}),
        ('respell', {'op': 'respell', 'refs': pick(x, lambda n: n.get('midi') == 78)}),
        ('accidental', {'op': 'accidental', 'refs': first, 'alter': 1}),
        ('courtesy', {'op': 'courtesy', 'refs': pick(x, note(3))}),
        ('fillbar', [{'op': 'restdel', 'refs': pick(x, rest(2))}, {'op': 'fillbar', 'bar': 2}]),
        ('unslur', [{'op': 'slur', 'refs': two}, {'op': 'unslur', 'refs': two[:1]}]),
        ('unmark', {'op': 'unmark', 'bars': [2]}),
        ('alt', {'op': 'alt', 'bar': 2, 'measure': alt}),
    ]


def cases():
    out = []
    add = lambda name, fn, **args: out.append({'name': name, 'fn': fn, 'args': args})
    scores = {'piano': PIANO, 'checked': CHECKED, 'lead': LEAD, 'two-parts': TWO}
    for sname, x in scores.items():
        add(f'{sname}: open', 'editnotes_preview', xml=x, ops=[])
        ops = ops_for(x)
        for name, op in ops: add(f'{sname}: {name}', 'editnotes_preview', xml=x, ops=op if isinstance(op, list) else [op])
        # a chain (the editor's undo steps are prefixes of one list) of the ops that work on their own
        chain = [op for name, op in ops if name in ('pitch', 'add', 'slur', 'chord', 'tempo', 'keysig', 'repeat')]
        add(f'{sname}: chain', 'editnotes_preview', xml=x, ops=chain)
        add(f'{sname}: apply', 'editnotes_apply', xml=x, ops=chain)
        add(f'{sname}: clip', 'editnotes_clip', xml=x, ops=chain[:1], start=[0, 0], end=[2, 0], staves=[1, 2] if sname != 'lead' else [1, 1])
        add(f'{sname}: lyrics melody', 'lyrics_melody', xml=x)
        add(f'{sname}: chords', 'score_chords', xml=x)
        add(f'{sname}: simple piano', 'simplepiano_preview', xml=x, settings={'level': 60, 'main': False, 'staccato': True, 'grace': True, 'marks': True})
        add(f'{sname}: sha', 'sha', xml=x)
        add(f'{sname}: credit', 'credit', xml=x, source='YouTube', ai=0)
        add(f'{sname}: credit arranged', 'credit', xml=x, source='From the score “x”', ai=0)
    add('short: bartime', 'editnotes_preview', xml=SHORT, ops=[{'op': 'bartime', 'bar': 1}])
    add('short: fillbar', 'editnotes_preview', xml=SHORT, ops=[{'op': 'fillbar', 'bar': 1}])
    # a typical long score (64 bars of piano) for the timings parity.mjs prints
    big = score(RH * 16, LH * 16)
    for name, op in [('open', None), ('pitch', {'op': 'pitch', 'refs': pick(big, note(40)), 'by': 1}),
                     ('len', {'op': 'len', 'refs': pick(big, note(41)), 'q': 2}), ('move', {'op': 'move', 'refs': pick(big, note(42)), 'to': 2}),
                     ('chord', {'op': 'chord', 'bar': 43, 'on': 0, 'text': 'F'})]:
        add(f'bench: {name}', 'editnotes_preview', xml=big, ops=[op] if op else [])
    # paste: a clip of the piano's first bars into bar 3
    clip = json.loads(engine.call('editnotes_clip', json.dumps({'xml': PIANO, 'ops': [], 'start': [0, 0], 'end': [1, 0], 'staves': [1, 1]})))['result']['clip']
    add('piano: paste', 'editnotes_preview', xml=PIANO, ops=[{'op': 'paste', 'at': [2, 0], 'staff': 1, 'clip': clip}])
    # the part switch (one part of a score of several)
    add('two-parts: piano part only', 'editnotes_preview', xml=TWO, ops=[{'op': 'pitch', 'refs': [0], 'by': 1}], part='P2')
    # rebase: the user's edits made on PIANO, the score changed meanwhile by another edit (clean merge + a conflict)
    other = sm.edit(PIANO, {'op': 'pitch', 'refs': pick(PIANO, note(3)), 'by': 2})[0]
    mine = [{'op': 'pitch', 'refs': pick(PIANO, note(0)), 'by': 1}, {'op': 'delete', 'refs': pick(PIANO, note(3))}]
    add('rebase: one merges, one clashes', 'editnotes_rebase', base=PIANO, cur=other, ops=mine)
    add('rebase: nothing changed meanwhile', 'editnotes_rebase', base=PIANO, cur=PIANO, ops=mine)
    # check bars, lyrics by hand, refusals
    add('check bar ok', 'check_bar', xml=CHECKED, bar=1, action='ok')
    mel = json.loads(engine.call('lyrics_melody', json.dumps({'xml': PIANO})))['result']
    lyr = {'line': mel.get('line'), 'verse': '1', 'notes': [{'ref': n['ref'], 'text': 'la', 'syllabic': 'single'} for n in mel['notes'][:3]]}
    add('lyrics apply', 'lyrics_apply', xml=PIANO, body=lyr)
    add('refused: bad op', 'editnotes_preview', xml=PIANO, ops=[{'op': 'len', 'refs': [0], 'q': 9}])
    add('refused: main note', 'simplepiano_preview', xml=PIANO, settings={'main': True})
    add('refused: nothing to save', 'editnotes_apply', xml=PIANO, ops=[])
    return out


def main(dest):
    cs = cases()
    for c in cs: c['expect'] = engine.call(c['fn'], json.dumps(c['args']))
    Path(dest).write_text(json.dumps({'cases': cs}), encoding='utf-8')
    ok = sum(json.loads(c['expect'])['ok'] for c in cs)
    print(f'{len(cs)} cases ({ok} answered, {len(cs) - ok} refused) -> {dest}')


if __name__ == '__main__':
    main(sys.argv[1])
