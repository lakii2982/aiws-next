import { readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { StandardWorkspace } from './aiws.ts'
import { CoreWorkGraphs } from './core-graphs.ts'

const { values } = parseArgs({ options: {
  workspace: { type: 'string' }, launcher: { type: 'string' }, job: { type: 'string' }, 'lease-file': { type: 'string' },
  check: { type: 'boolean' }, apply: { type: 'boolean' }, help: { type: 'boolean' },
} })

async function run() {
  if (values.help) {
    console.log('Usage: node lib/work-graph-migration.js --workspace <path> --launcher <path> [--job <JOB-ID>] (--check | --apply [--lease-file <path>])')
    return
  }
  if (values.apply === values.check || (values['lease-file'] && !values.apply)) throw new Error('请明确指定 --check 或 --apply')
  const root = values.workspace
  const launcher = values.launcher
  if (!root || !launcher || !isAbsolute(root) || !isAbsolute(launcher)) throw new Error('需要明确指定 --workspace 与 --launcher 的绝对路径')
  if (values.job !== undefined && !/^JOB-\d+$/.test(values.job)) throw new Error('无效的任务编号')
  const workspace = new StandardWorkspace(await realpath(root), launcher)
  const legacyFile = join(workspace.root, '.workspace', 'local-work', 'graphs.json')
  const leaseFile = values['lease-file']
  let leaseTokens: Record<string, string> | undefined
  if (leaseFile) {
    const info = await stat(leaseFile)
    if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error('租约文件必须只允许当前用户访问')
    const raw = await readFile(leaseFile, 'utf8')
    const parsed = z.record(z.string().regex(/^JOB-\d+$/), z.string().min(1)).safeParse(parseLeaseFile(raw))
    if (!parsed.success) throw new Error('租约文件需要提供任务编号到租约令牌的映射')
    leaseTokens = parsed.data
  }
  const graphs = new CoreWorkGraphs(workspace, legacyFile)
  const result = await graphs.migrateLegacy({ checkOnly: values.check, jid: values.job, leaseTokens })
  console.log(JSON.stringify(result))
}

function parseLeaseFile(raw: string): unknown {
  try { return JSON.parse(raw) } catch { throw new Error('租约文件不是有效 JSON') }
}

run().catch(error => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
