// Run this checkout's Core, even when a previous desktop installation is on PATH.
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { access, mkdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const engine = fileURLToPath(new URL('./engine/', import.meta.url))
const args = process.argv.slice(2)
const pythonArgs = args[0] === '--mcp'
  ? ['-c', 'from aiws.mcp_server import main; main()']
  : args.length === 1 && args[0] === '--python-path'
    ? ['-c', 'import sys; print(sys.executable)']
    : ['-m', 'aiws', ...args]
const env = { ...process.env, PYTHONPATH: engine, PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' }
delete env.AIWS_LAUNCHER
delete env.PYTHONHOME
const localUv = join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'uv.exe' : 'uv')
const uv = process.env.UV || (existsSync(localUv) ? localUv : 'uv')

const buildRuntime = `import fcntl, subprocess, sys
from pathlib import Path

uv, environment, requirements, digest = sys.argv[1:]
root = Path(environment)
python = root / 'bin' / 'python'
marker = root / '.ready'
with (root.parent / (root.name + '.lock')).open('a+') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    if python.is_file() and marker.is_file() and marker.read_text() == digest:
        sys.exit(0)
    subprocess.run([uv, 'venv', '--allow-existing', '--python', '3.12', environment], check=True)
    subprocess.run([uv, 'pip', 'sync', '--python', str(python), requirements], check=True)
    temporary = root / '.ready.tmp'
    temporary.write_text(digest)
    temporary.replace(marker)
`

async function preparePython() {
  if (process.env.AIWS_NEXT_PYTHON) return process.env.AIWS_NEXT_PYTHON
  const requirements = join(engine, 'requirements.lock')
  const digest = createHash('sha256').update(await readFile(requirements)).digest('hex')
  const cache = process.env.XDG_CACHE_HOME && isAbsolute(process.env.XDG_CACHE_HOME)
    ? process.env.XDG_CACHE_HOME : join(homedir(), '.cache')
  const environment = join(cache, 'aiws-next', 'python', `${process.platform}-${process.arch}-3.12-${digest}`)
  const python = join(environment, 'bin', 'python')
  if (await readFile(join(environment, '.ready'), 'utf8').catch(() => '') === digest
    && await access(python, constants.X_OK).then(() => true, () => false)) return python
  await mkdir(dirname(environment), { recursive: true, mode: 0o700 })
  // The location survives uv's bootstrap subprocess and is shared by Core and scoped Office calls.
  await promisify(execFile)(uv, ['run', '--no-config', '--no-project', '--python', '3.12', '--', 'python', '-c',
    buildRuntime, uv, environment, requirements, digest], { cwd: engine, env, timeout: 80_000, maxBuffer: 1024 * 1024 })
  await access(python, constants.X_OK)
  return python
}

try {
  const python = await preparePython()
  const child = spawn(python, pythonArgs, { cwd: engine, env, stdio: 'inherit' })
  child.once('error', error => { console.error(`Cannot start the bundled Core (${error.code}).`); process.exitCode = 1 })
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig))
  child.once('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0) })
} catch (error) {
  console.error(`Cannot prepare the bundled Core (${error.code ?? 'runtime unavailable'}). Install uv or set AIWS_NEXT_PYTHON to Python 3.11+ with the bundled requirements.`)
  process.exitCode = 1
}
