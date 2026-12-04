import { execFile } from 'node:child_process'
import { access, constants } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const root = dirname(createRequire(import.meta.url).resolve('aiws-next/package.json'))
export const bundledCore = join(root, 'components/core/run.mjs')
export const bundledBridge = join(root, 'components/agent-bridge/server/bridge.mjs')

let python: Promise<string> | undefined
export function resolveOfficePython() {
  if (process.env.AIWS_OFFICE_PYTHON) return Promise.resolve(process.env.AIWS_OFFICE_PYTHON)
  if (python) return python
  python = promisify(execFile)(process.execPath, [bundledCore, '--python-path'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 90_000, maxBuffer: 64 * 1024,
  }).then(async ({ stdout }) => {
    const path = stdout.trim()
    if (!isAbsolute(path) || /[\r\n\u0000]/u.test(path)) throw new Error('内置 Core 未返回可用的解释器路径。')
    await access(path, constants.X_OK)
    return path
  }).catch(error => {
    python = undefined
    throw new Error('内置 Core 的锁定 Python 环境不可用。', { cause: error })
  })
  return python
}
