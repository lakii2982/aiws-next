from pathlib import Path
import shlex
import shutil
import sys

import pytest


@pytest.fixture(scope='session')
def core_launchers(tmp_path_factory):
    """Exercise the packaged launchers with this test's locked interpreter."""
    component = Path(__file__).resolve().parents[2]
    checkout = tmp_path_factory.mktemp('core-launchers')
    for relative in ('aiws', 'engine/upgrade.py', 'engine/workspace_rules.md'):
        target = checkout / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(component / relative, target)
    commands = checkout / 'engine/.venv/bin'
    commands.mkdir(parents=True)
    interpreter = shlex.quote(sys.executable)
    source = shlex.quote(str(component / 'engine'))
    for name, args in (('python', ''), ('aiws', '-m aiws'), ('aiws-mcp', '-m aiws.mcp_server_entry')):
        command = commands / name
        command.write_text(f'#!/bin/sh\nexport PYTHONPATH={source}\nexec {interpreter} {args} "$@"\n')
        command.chmod(0o755)
    return checkout
