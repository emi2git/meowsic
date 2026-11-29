"""Facebook links: tried as a visitor first; the browser's login only when needed, and never a hang on the
macOS Keychain dialog (the cause of both Facebook transcriptions failing on 2026-11-29: yt-dlp timed out
after 120 s waiting for "Chrome Safe Storage"). A timeout also kills yt-dlp's helpers."""
import os
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'transcribe'))
from pipeline import stages  # noqa: E402

FB = 'https://www.facebook.com/reel/123/?fs=e'


def tool(d: Path, name: str, body: str):
    p = d / name
    p.write_text('#!/bin/sh\n' + body)
    p.chmod(0o755)


@pytest.fixture
def bin_(tmp_path, monkeypatch):
    d = tmp_path / 'bin'
    d.mkdir()
    monkeypatch.setenv('PATH', f'{d}{os.pathsep}{os.environ["PATH"]}')
    monkeypatch.setattr(stages.sys, 'platform', 'darwin')
    monkeypatch.setattr(stages, 'LOGIN_BROWSER', 'chrome')
    monkeypatch.setattr(stages, 'KEYCHAIN_WAIT', 2)
    stages.login_ready.cache_clear()
    yield d
    stages.login_ready.cache_clear()


def calls(d):
    f = d / 'calls'
    return f.read_text().splitlines() if f.exists() else []


def test_public_reel_needs_no_login(bin_):
    tool(bin_, 'yt-dlp', f'echo "$*" >> {bin_}/calls\nprintf "123\\tA reel\\t15.8\\n"\n')
    tool(bin_, 'security', f'echo keychain >> {bin_}/calls\nsleep 30\n')
    out = stages.ytdlp(FB, ['--print', 'x'], 10)
    assert out.startswith('123\t')
    assert len(calls(bin_)) == 1 and '--cookies-from-browser' not in calls(bin_)[0]


def test_locked_keychain_fails_fast_with_a_clear_message(bin_):
    tool(bin_, 'yt-dlp', f'echo "$*" >> {bin_}/calls\necho "ERROR: login required" >&2\nexit 1\n')
    tool(bin_, 'security', f'echo $$ > {bin_}/sec.pid\nsleep 30\n')  # a Keychain dialog no one answers
    t = time.time()
    with pytest.raises(RuntimeError) as e:
        stages.ytdlp(FB, ['--print', 'x'], 10)
    assert time.time() - t < 8
    assert 'Always Allow' in str(e.value) and 'login required' in str(e.value)
    assert all('--cookies-from-browser' not in c for c in calls(bin_))  # never started the hanging call
    pid = int((bin_ / 'sec.pid').read_text())
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


def test_login_used_when_visitor_fails_and_keychain_allows(bin_):
    tool(bin_, 'yt-dlp', f'echo "$*" >> {bin_}/calls\ncase "$*" in *cookies*) echo ok;; *) exit 1;; esac\n')
    tool(bin_, 'security', 'echo secret\n')
    assert stages.ytdlp(FB, ['--print', 'x'], 10).strip() == 'ok'
    c = calls(bin_)
    assert len(c) == 2 and '--cookies-from-browser chrome' in c[1]


def test_youtube_never_borrows_a_login(bin_):
    tool(bin_, 'yt-dlp', f'echo "$*" >> {bin_}/calls\nexit 1\n')
    with pytest.raises(RuntimeError, match='yt-dlp failed'):
        stages.ytdlp('https://youtu.be/abcdefghijk', ['--print', 'x'], 10)
    assert len(calls(bin_)) == 1


def test_timeout_kills_the_helpers_too(bin_):
    tool(bin_, 'slowtool', f'sleep 30 &\necho $! > {bin_}/child.pid\nwait\n')
    with pytest.raises(RuntimeError, match='timed out after 1s'):
        stages._run(['slowtool'], 1)
    pid = int((bin_ / 'child.pid').read_text())
    time.sleep(0.2)
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)
