#!/usr/bin/env python3
"""Stage a paired local release, then switch only the selected workspace and profile."""

import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import tarfile
import tempfile


def record(path, data):
    write(path, json.dumps(data, ensure_ascii=False).encode())


def write(path, data):
    mode = path.stat().st_mode & 0o777 if path.is_file() else 0o600
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as handle:
        temp = Path(handle.name)
        try:
            os.fchmod(handle.fileno(), mode)
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


@contextmanager
def release_lock(path, *, shared=False):
    with path.open('a+') as handle:
        try:
            mode = fcntl.LOCK_SH if shared else fcntl.LOCK_EX
            fcntl.flock(handle, mode | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise RuntimeError(f'Another operation is active at {path}; retry when it finishes') from error
        yield


def sha256(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def run(argv, cwd=None, *, env=None, timeout=None):
    result = subprocess.run(argv, cwd=cwd, env=env, timeout=timeout, text=True, capture_output=True, check=False)
    if result.returncode:
        raise RuntimeError((result.stderr or result.stdout).strip()[-1800:])
    return result.stdout


def stage_plugin(profile, archive):
    releases = profile / '.aiws-next-releases'
    releases.mkdir(mode=0o700, exist_ok=True)
    digest = sha256(archive)
    final = releases / digest
    with release_lock(releases / 'stage.lock'):
        if (final / '.ready').is_file():
            return final
        with tempfile.TemporaryDirectory(dir=releases) as scratch:
            scratch = Path(scratch)
            copied = scratch / 'release.tgz'
            copied.write_bytes(archive.read_bytes())
            if sha256(copied) != digest:
                raise RuntimeError('Plug-in archive changed while staging')
            with tarfile.open(copied, 'r:gz') as package:
                names = set()
                for member in package:
                    path = Path(member.name)
                    if (len(path.parts) < 2 or path.parts[0] != 'package' or '..' in path.parts
                            or not (member.isfile() or member.isdir()) or member.name in names):
                        raise RuntimeError('Unexpected plug-in archive entry')
                    names.add(member.name)
                package.extractall(scratch, filter='data')
            root = scratch / 'package'
            manifest = json.loads((root / 'package.json').read_bytes())
            required = ['lib/client.js', 'lib/index.js', 'lib/local-work.js', 'lib/work-graph-migration.js',
                        'lib/work-release-verification.js', 'cordis.patch.yml', 'scripts/work-readback.py']
            if manifest['name'] != 'aiws-next' or not all((root / item).is_file() for item in required):
                raise RuntimeError('Incomplete AIWS NEXT plug-in archive')
            deps = scratch / 'dependencies'
            deps.mkdir()
            record(deps / 'package.json', {'private': True, 'dependencies': manifest['dependencies']})
            run(['pnpm', 'install', '--ignore-workspace', '--prod', '--ignore-scripts',
                 '--config.auto-install-peers=false'], cwd=deps)
            (deps / 'node_modules').rename(root / 'node_modules')
            run(['node', root / 'lib/work-graph-migration.js', '--help'])
            write(root / '.ready', digest.encode())
            root.rename(final)
    return final


def stage_core(boot, core, commit):
    releases = core / '.aiws-releases'
    releases.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=releases) as scratch:
        return boot['prepare'](core, commit, Path(scratch))


def staged_core(releases, commit):
    candidate = releases / commit
    if not (candidate / '.ready').is_file() or (candidate / '.ready').read_text() != commit:
        raise RuntimeError('Stage the requested Core before activation')
    return candidate


def activate_core(boot, core, workspace, commit, jid):
    releases, state = boot['directories'](core, workspace)
    candidate = staged_core(releases, commit)
    state.mkdir(parents=True, exist_ok=True)
    active = boot['current'](core, state)
    params = json.dumps({'jid': jid})
    current = boot['cli'](active, workspace, 'job', 'resume', '--params', params)
    result = boot['cli'](candidate, workspace, 'call', 'get_orchestration', '--params', params)
    if result['job_id'] != jid or result['revision'] != current['revision']:
        raise RuntimeError('Core releases disagree about the selected work record; retry after current activity')
    with release_lock(state / 'session.lock'):
        if boot['current'](core, state) != active:
            raise RuntimeError('Another release became active during checks; retry after inspecting it')
        if active == candidate:
            return {'core': commit, 'revision': result['revision']}
        journal = state / 'upgrade.json'
        old = json.loads(journal.read_text()) if journal.is_file() else {}
        if old.get('phase') == 'activating':
            raise RuntimeError('The Core launcher has an interrupted upgrade to recover')
        previous = None if active == core else active.name
        report = {'schema_version': 1, 'phase': 'activating', 'channel': 'aiws-next', 'target': commit,
                  'previous': previous, 'checked_job': jid, 'checked_revision': result['revision']}
        record(journal, report)
        try:
            write(state / 'active', commit.encode())
            record(journal, {**report, 'phase': 'complete'})
        except Exception:
            boot['restore_pointer'](state / 'active', previous)
            record(journal, {**report, 'phase': 'rolled_back'})
            raise
        return {'core': commit, 'previousCore': previous, 'revision': result['revision']}


def rollback_core(boot, core, workspace, commit):
    _, state = boot['directories'](core, workspace)
    with release_lock(state / 'session.lock'):
        journal = state / 'upgrade.json'
        saved = json.loads(journal.read_text())
        if (saved['target'] != commit or saved.get('channel') != 'aiws-next'
                or boot['current'](core, state).name != commit):
            raise RuntimeError('The active Core is not the paired release recorded for rollback')
        boot['restore_pointer'](state / 'active', saved['previous'])
        record(journal, {**saved, 'phase': 'rolled_back'})
    return {'core': saved['previous']}


def replace_link(link, value):
    with tempfile.TemporaryDirectory(dir=link.parent) as scratch:
        temporary = Path(scratch) / link.name
        temporary.symlink_to(value)
        temporary.replace(link)


def verify_plugin(release, candidate):
    ready = release / '.ready'
    if not ready.is_file() or ready.read_text() != release.name:
        raise RuntimeError('Stage the requested plug-in archive before verification')
    verification = release / 'lib/work-release-verification.js'
    if not verification.is_file():
        raise RuntimeError('The staged plug-in does not include the Core compatibility check')
    cli = candidate / 'engine/.venv/bin/aiws'
    mcp = candidate / 'engine/.venv/bin/aiws-mcp'
    with tempfile.TemporaryDirectory(prefix='aiws-next-release-check-') as scratch:
        scratch = Path(scratch).resolve()
        workspace = scratch / 'workspace'
        # Core's MCP launches CLI calls through this exact staged executable. The test
        # gets neither the user's home/configuration nor the target workspace/launcher.
        env = {'PATH': os.environ.get('PATH', os.defpath), 'HOME': str(scratch), 'TMPDIR': str(scratch),
               'AIWS_WORKSPACE': str(workspace), 'AIWS_LAUNCHER': str(cli), 'DSH_HOME': str(scratch / 'dsh')}
        try:
            run([cli, '--workspace', workspace, 'init'], cwd=scratch, env=env, timeout=30)
            report = json.loads(run(['node', verification, workspace, mcp], cwd=scratch, env=env, timeout=120))
        except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
            raise RuntimeError(f'Plug-in compatibility check failed: {error}') from error
    if report.get('checked') is not True or report.get('retryReusedJob') is not True or report.get('resumeReadOnly') is not True:
        raise RuntimeError('Plug-in compatibility check did not verify intake, retry and read-only resume')
    return report


def switch_plugin(profile, release, check, verify):
    releases = release.parent
    link = profile / 'node_modules/aiws-next'
    with release_lock(releases / 'switch.lock'):
        if not (release / '.ready').is_file() or not link.is_symlink():
            raise RuntimeError('The staged archive and an existing linked AIWS NEXT install are required')
        # Check the selected migration and package before updating the profile.
        verification = verify()
        migration = json.loads(run(check))
        if migration['pending']:
            raise RuntimeError('Import the selected legacy task before switching the plug-in')
        result = {'plugin': str(release), 'verification': verification, 'migration': migration}
        if link.resolve() == release:
            return result
        manifest = profile / 'package.json'
        lockfiles = [profile / 'pnpm-lock.yaml', profile / 'node_modules/.pnpm/lock.yaml']
        dependency = f'link:{release.relative_to(profile).as_posix()}'
        source = manifest.read_text()
        previous = json.loads(source)['dependencies']['aiws-next']
        if not previous.startswith('link:'):
            raise RuntimeError('The profile uses a managed AIWS NEXT install; use its package manager')
        pattern = r'("aiws-next"\s*:\s*)' + re.escape(json.dumps(previous, ensure_ascii=False))
        updated, count = re.subn(pattern, lambda found: found[1] + json.dumps(dependency), source)
        if count != 1:
            raise RuntimeError('Unable to locate the profile AIWS NEXT dependency')
        changes = {manifest: (source, updated)}
        for path in lockfiles:
            if path.is_file():
                source = path.read_text()
                regex = r'(^      aiws-next:\n        specifier: )[^\n]*(\n        version: )[^\n]*'
                updated, count = re.subn(regex, lambda found: found[1] + dependency + found[2] + dependency,
                                         source, flags=re.MULTILINE)
                if count != 1:
                    raise RuntimeError(f'Unable to locate the profile AIWS NEXT lock entry in {path}')
                changes[path] = (source, updated)
        previous_link = os.readlink(link)
        target_link = os.path.relpath(release, link.parent)
        journal = release / 'profile-switch.json'
        saved = {'previousLink': previous_link, 'targetLink': target_link, 'previousDependency': previous,
                 'files': {str(path.relative_to(profile)): [source, updated]
                           for path, (source, updated) in changes.items()}}
        record(journal, saved)
        try:
            for path, (_, updated) in changes.items():
                write(path, updated.encode())
            replace_link(link, target_link)
        except Exception:
            restore_plugin(profile, saved, link)
            raise
        return {**result, 'previousLink': previous_link}


def restore_plugin(profile, saved, link):
    if os.readlink(link) not in (saved['targetLink'], saved['previousLink']):
        raise RuntimeError('The AIWS NEXT link has changed since the switch')
    for name, (source, updated) in saved['files'].items():
        if (profile / name).read_text() not in (source, updated):
            raise RuntimeError(f'The profile has changed since the switch: {name}')
    for name, (source, _) in saved['files'].items():
        write(profile / name, source.encode())
    replace_link(link, saved['previousLink'])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['stage', 'verify-plugin', 'activate-core', 'activate-plugin', 'rollback-core', 'rollback-plugin'])
    parser.add_argument('--workspace', type=Path, required=True)
    parser.add_argument('--launcher', type=Path, required=True)
    parser.add_argument('--profile-dir', type=Path, required=True)
    parser.add_argument('--core-sha', required=True)
    parser.add_argument('--archive', type=Path, required=True)
    parser.add_argument('--job', required=True)
    args = parser.parse_args()
    if not re.fullmatch(r'[a-f0-9]{40}', args.core_sha) or not re.fullmatch(r'JOB-\d+', args.job):
        parser.error('Use an exact Core commit and a valid job ID')
    core = args.launcher.resolve(strict=True).parent
    workspace = args.workspace.resolve(strict=True)
    profile = args.profile_dir.resolve(strict=True)
    release = profile / '.aiws-next-releases' / sha256(args.archive)
    if not (workspace / '.workspace/config.json').is_file() or not (profile / 'package.json').is_file():
        parser.error('Use an initialized Core workspace and DSH profile')
    boot = runpy.run_path(str(core / 'engine/upgrade.py'))
    if args.action == 'stage':
        result = {'plugin': str(stage_plugin(profile, args.archive)),
                  'core': str(stage_core(boot, core, args.core_sha))}
    elif args.action == 'verify-plugin':
        releases, _ = boot['directories'](core, workspace)
        result = verify_plugin(release, staged_core(releases, args.core_sha))
    elif args.action == 'activate-core':
        result = activate_core(boot, core, workspace, args.core_sha, args.job)
    elif args.action == 'activate-plugin':
        check = ['node', release / 'lib/work-graph-migration.js', '--workspace', workspace,
                 '--launcher', args.launcher, '--job', args.job, '--check']
        releases, state = boot['directories'](core, workspace)
        candidate = staged_core(releases, args.core_sha)
        with release_lock(state / 'session.lock', shared=True):
            if boot['current'](core, state) != candidate:
                raise RuntimeError('Activate the paired Core release before switching the plug-in')
            result = switch_plugin(profile, release, check, lambda: verify_plugin(release, candidate))
    elif args.action == 'rollback-plugin':
        with release_lock(release.parent / 'switch.lock'):
            saved = json.loads((release / 'profile-switch.json').read_text())
            restore_plugin(profile, saved, profile / 'node_modules/aiws-next')
            result = {'plugin': saved['previousLink']}
    else:
        result = rollback_core(boot, core, workspace, args.core_sha)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except (OSError, RuntimeError, ValueError) as error:
        raise SystemExit(str(error)) from error
