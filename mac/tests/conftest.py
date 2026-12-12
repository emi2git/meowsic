"""Every test runs with its own state / log / temp folders and test tokens; nothing touches ~/Documents/Meowsic,
the live server, the Keychain items or the real Synology folder."""
import os
import shutil
import sys
import tempfile
from pathlib import Path

_T = Path(tempfile.mkdtemp(prefix='meowsic-mac-tests-'))
os.environ.update({'MEOWSIC_STATE_DIR': str(_T / 'state'), 'MEOWSIC_MAC_LOG_DIR': str(_T / 'logs'), 'MEOWSIC_NO_NOTIFY': '1',
                   'MEOWSIC_PDF': '0', 'MEOWSIC_DATA': str(_T / 'no-data')})
os.environ.pop('MEOWSIC_CLOUD_URL', None)
os.environ.pop('MEOWSIC_BACKUP_DIR', None)
MAC = Path(__file__).resolve().parents[1]
REPO = MAC.parent
sys.path.insert(0, str(MAC))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import pytest  # noqa: E402

from fake_cloud import BACKUP, HELPER, Fake  # noqa: E402

PY = REPO / 'server' / '.venv' / 'bin' / 'python'


def pytest_sessionfinish(session, exitstatus):
    shutil.rmtree(_T, ignore_errors=True)


@pytest.fixture
def fake():
    f = Fake()
    yield f
    f.close()


@pytest.fixture
def engines(tmp_path):
    """The stub engines with the .venv/bin/python links the runners look for."""
    d = tmp_path / 'engines'
    shutil.copytree(MAC / 'tests' / 'stub_engines', d)
    for k in ('transcribe', 'omr'):
        (d / k / '.venv' / 'bin').mkdir(parents=True)
        (d / k / '.venv' / 'bin' / 'python').symlink_to(PY)
    return d


@pytest.fixture
def helper_env(tmp_path, engines, fake):
    tmp = tmp_path / 'tmp'
    tmp.mkdir()
    return {**os.environ, 'MEOWSIC_HELPER_TOKEN': HELPER, 'MEOWSIC_BACKUP_TOKEN': BACKUP, 'MEOWSIC_HELPER_STUB_ENGINES': str(engines),
            'TMPDIR': str(tmp), 'MEOWSIC_CLOUD_URL': fake.url}
