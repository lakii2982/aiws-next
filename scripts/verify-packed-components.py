"""Open both installed MCP servers and read back an isolated project."""
import argparse
import asyncio
import json
from pathlib import Path
import shutil
import sys
import tarfile
import tempfile

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def call(node, entry, name, arguments, env, cwd):
    params = StdioServerParameters(command=node, args=list(map(str, entry)), env=env, cwd=cwd)
    async with stdio_client(params) as (reader, writer):
        async with ClientSession(reader, writer) as session:
            await session.initialize()
            result = await session.call_tool(name, arguments)
            assert not result.isError, name
            return json.loads(result.content[0].text)


async def verify(package, root):
    node = shutil.which('node')
    assert node, 'Node.js required'
    home = root / 'home'
    home.mkdir()
    workspace = root / 'Workspace'
    # Simulate an upgrade that still has the old launcher and Bridge paths configured.
    env = {'HOME': str(home), 'PATH': '/usr/bin:/bin', 'SHELL': '/nonexistent',
           'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null',
           'AIWS_LAUNCHER': str(root / 'removed-core'), 'AIWS_CORE_LAUNCHER': str(root / 'removed-core'),
           'AIWS_AGENT_BRIDGE_SERVER': str(root / 'removed-bridge'), 'AIWS_WORKSPACE': str(workspace),
           'AGENT_BRIDGE_HOME': str(root / 'bridge-state'), 'AGENT_BRIDGE_WORK': str(root / 'bridge-work'),
           'AGENT_BRIDGE_PROTOCOL': 'exec',  # The catalog must not start provider CLI configuration probes.
           'AIWS_NEXT_PYTHON': sys.executable}
    core = package / 'components/core/run.mjs'
    bridge = package / 'components/agent-bridge/server/bridge.mjs'
    init = await asyncio.create_subprocess_exec(node, core, '--workspace', workspace, 'init',
                                                cwd=root, env=env, stdout=asyncio.subprocess.DEVNULL)
    try:
        assert await init.wait() == 0, 'Core init'
    finally:
        if init.returncode is None:
            init.kill()
            await init.wait()
    created = await call(node, [core, '--mcp'], 'create_project', {'name': 'Packed fixture'}, env, root)
    projects = await call(node, [core, '--mcp'], 'list_projects', {}, env, root)
    assert created['ok'] and projects['ok']
    assert 'Packed fixture' in {item['name'] for item in projects['result']['items']}
    catalog = await call(node, [bridge], 'list_agents', {'probe': False}, env, root)
    assert {'kimi', 'codex'} <= {item['agent'] for item in catalog['agents']}
    print('Installed Core project readback and Bridge catalog passed.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('path', type=Path, help='release archive or installed plugin directory')
    parser.add_argument('--installed', action='store_true', help='verify a directory without copying the installation')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='aiws-next-package-') as directory:
        root = Path(directory)
        package = args.path.resolve(strict=True)
        if not args.installed:
            with tarfile.open(package) as archive:
                for item in archive:
                    assert not {'.venv', '__pycache__', '.aiws-releases'} & set(Path(item.name).parts)
                archive.extractall(root, filter='data')
            package = root / 'package'
        asyncio.run(asyncio.wait_for(verify(package, root), timeout=120))


if __name__ == '__main__':
    main()
