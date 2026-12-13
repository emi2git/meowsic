"""web/index.html's modulepreload list and web/sw.js's precache list (SHELL_FILES + BUILD) match web/ itself:
scripts/web-shell.mjs --check fails when an import, an app file or a file's content changed without rerunning it
(the app shell is cache-first: a stale list would keep devices on old files)."""
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]


@pytest.mark.skipif(not shutil.which('node'), reason='node is needed')
def test_web_shell_lists_are_current():
    r = subprocess.run(['node', str(REPO / 'scripts' / 'web-shell.mjs'), '--check'], capture_output=True, text=True, timeout=60)
    assert r.returncode == 0, r.stdout + r.stderr
