import io
import importlib.util
from pathlib import Path
import tarfile

import pytest

engine = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('employee_upgrade_hardening', engine / 'upgrade.py')
upgrade = importlib.util.module_from_spec(spec)
spec.loader.exec_module(upgrade)

SHA = 'a' * 40
ARCHIVE_ROOT = f'aiws-next-{SHA}'
CORE = f'{ARCHIVE_ROOT}/components/core'


def _archive(path, entries):
    with tarfile.open(path, 'w:gz') as package:
        for name, size in entries:
            item = tarfile.TarInfo(name)
            item.size = size
            package.addfile(item, io.BytesIO(b'x' * size))
    return path


def test_unpack_rejects_too_many_members(tmp_path, monkeypatch):
    monkeypatch.setattr(upgrade, 'MAX_MEMBERS', 2)
    path = _archive(tmp_path / 'r.tar.gz', [(f'{CORE}/f{i}', 1) for i in range(3)])
    with tarfile.open(path) as package:
        with pytest.raises(ValueError, match='too many entries'):
            upgrade.unpack(package, SHA, tmp_path / 'out')


def test_unpack_rejects_oversized_file(tmp_path, monkeypatch):
    monkeypatch.setattr(upgrade, 'MAX_FILE_BYTES', 4)
    path = _archive(tmp_path / 'r.tar.gz', [(f'{CORE}/big', 10)])
    with tarfile.open(path) as package:
        with pytest.raises(ValueError, match='too large'):
            upgrade.unpack(package, SHA, tmp_path / 'out')


def test_unpack_rejects_parent_traversal(tmp_path):
    path = _archive(tmp_path / 'r.tar.gz', [(f'{CORE}/../escape', 1)])
    with tarfile.open(path) as package:
        with pytest.raises(ValueError, match='Unexpected release archive path'):
            upgrade.unpack(package, SHA, tmp_path / 'out')


def test_unpack_rejects_a_foreign_root(tmp_path):
    path = _archive(tmp_path / 'r.tar.gz', [('other-root/file', 1)])
    with tarfile.open(path) as package:
        with pytest.raises(ValueError, match='Unexpected release archive path'):
            upgrade.unpack(package, SHA, tmp_path / 'out')


def test_unpack_keeps_only_the_core_subtree_in_standalone_layout(tmp_path):
    path = _archive(tmp_path / 'r.tar.gz', [
        (f'{ARCHIVE_ROOT}/lib/index.js', 8),
        (f'{ARCHIVE_ROOT}/components/agent-bridge/server.mjs', 8),
        (f'{CORE}/install.sh', 1),
        (f'{CORE}/engine/upgrade-schema.txt', 2),
    ])
    out = tmp_path / 'out'
    with tarfile.open(path) as package:
        assert upgrade.unpack(package, SHA, out) == 2
    assert (out / 'install.sh').read_bytes() == b'x'
    assert (out / 'engine/upgrade-schema.txt').read_bytes() == b'xx'
    assert {path.name for path in out.iterdir()} == {'install.sh', 'engine'}


def test_unpack_rejects_next_release_without_core(tmp_path):
    path = _archive(tmp_path / 'r.tar.gz', [(f'{ARCHIVE_ROOT}/lib/index.js', 8)])
    with tarfile.open(path) as package:
        with pytest.raises(ValueError, match='does not contain components/core'):
            upgrade.unpack(package, SHA, tmp_path / 'out')


def test_resolve_main_honours_the_pinned_commit(monkeypatch):
    monkeypatch.setenv('AIWS_UPGRADE_SHA', 'b' * 40)
    assert upgrade.resolve_main() == 'b' * 40


def test_resolve_main_rejects_a_malformed_pin(monkeypatch):
    monkeypatch.setenv('AIWS_UPGRADE_SHA', 'not-a-sha')
    with pytest.raises(ValueError, match='AIWS_UPGRADE_SHA'):
        upgrade.resolve_main()
