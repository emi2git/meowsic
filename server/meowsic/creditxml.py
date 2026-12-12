"""The credits on a score's MusicXML (pure: no DB, files or FastAPI, so the browser engine runs it too).
score_byline = what Meowsic did ("Transcribed by Meowsic" …); credit_xml puts composer + that line in the file.
db.py re-exports both (and NOT_ARTIST)."""
import re

AI_SOURCE = 'Meowsic'            # the source of every score Meowsic writes itself (the artist is the song's real artist)
OLD_CREDITS = ('Meowsic AI',)    # earlier names for it: read and shown as "Meowsic"
NOT_ARTIST = (AI_SOURCE, *OLD_CREDITS)  # an earlier one-off put these in scores' Artist: not a real artist


def score_byline(source: str = '', ai=0) -> str:
    """The small credit drawn on a score: what Meowsic did. Versions made from another score: arranged; pieces Meowsic
    wrote itself: made; recordings / videos / audio files and photo → score: transcribed (scores read from a sheet said
    "Read by Meowsic" until Nov 2026: still matched below, and POST /api/items/{id}/credit rewrites it)."""
    s = source or ''
    if s.startswith('From the score'): return 'Arranged by Meowsic'
    if ai or s in NOT_ARTIST: return 'Made by Meowsic'
    return 'Transcribed by Meowsic'


def _xesc(s: str) -> str:
    return s.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')


def credit_xml(x: str, artist: str | None = None, by: str = 'Made by Meowsic') -> str:
    """The MusicXML's credits: composer = the song's real artist (artist=None keeps the composer it has, unless that
    is Meowsic), plus an arranger credit `by` ("Transcribed by Meowsic"…). Other creators go."""
    if artist is None:
        m = re.search(r'<creator\b[^>]*type="composer"[^>]*>([\s\S]*?)</creator>', x)
        artist = m[1].strip() if m else ''
        artist = artist.replace('&lt;', '<').replace('&gt;', '>').replace('&amp;', '&')
    artist = (artist or '').strip()
    if artist in NOT_ARTIST or re.fullmatch(r'(?:made|transcribed|arranged|read) by meowsic', artist, re.I): artist = ''
    # a version arranged from a transcription keeps "Transcribed by Meowsic" (an old "Read by Meowsic" too) before "Arranged by"
    was = by == 'Arranged by Meowsic' and re.search(r'<creator\b[^>]*>\s*(?:transcribed|read) by meowsic\s*</creator>', x, re.I)
    x = re.sub(r'<creator\b[^>]*>[\s\S]*?</creator>|<creator\b[^>]*/>', '', x)
    c = (f'<creator type="composer">{_xesc(artist)}</creator>' if artist else '') + \
        ('<creator type="arranger">Transcribed by Meowsic</creator>' if was else '') + (f'<creator type="arranger">{_xesc(by)}</creator>' if by else '')
    if not c: return x
    if '<identification>' in x: return x.replace('<identification>', '<identification>' + c, 1)
    if re.search(r'<identification\s*/>', x): return re.sub(r'<identification\s*/>', '<identification>' + c + '</identification>', x, count=1)
    return re.sub(r'(<part-list\b)', '<identification>' + c + r'</identification>\1', x, count=1)
