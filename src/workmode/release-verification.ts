import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, readdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { StandardWorkspace } from './aiws.ts'
import { CoreWorkGraphs } from './core-graphs.ts'

async function verify(): Promise<void> {
  const [root, launcher] = process.argv.slice(2)
  assert(root && launcher && isAbsolute(root) && isAbsolute(launcher), '需要临时工作区和固定 Core MCP 启动器的绝对路径')
  const workspace = new StandardWorkspace(await realpath(root), launcher)
  const state = join(workspace.root, '.workspace')
  assert.deepEqual(await readdir(join(state, 'jobs')), [], '验收前必须使用全新的工作区')
  const projectName = '发布验收虚构项目'
  const source = '虚构材料.md'
  const projectIdentity = z.object({ project_id: z.string(), path: z.string() })
  const project = projectIdentity.parse(await workspace.call('create_project', { name: projectName }))
  const metadata = z.object({ state_hash: z.string() }).parse(await workspace.call('get_project', { project_id: project.project_id }))
  await workspace.call('update_project', {
    project_id: project.project_id, expected_hash: metadata.state_hash,
    patch: { goal: '用于验证大项目简报。' + '虚构项目资料用于本地发布验收。'.repeat(550) },
  })
  const projectDir = join(workspace.root, project.path)
  await writeFile(join(projectDir, '资料', source), '# 此文件仅用于发布验收\n', { flag: 'wx' })

  const sessionId = 'session-' + randomUUID()
  const request = { sessionId, intent: '整理虚构项目资料', project: projectName, newTask: true }
  const opened = await workspace.open(request)
  assert('jid' in opened, '大项目中的新任务未成功接单')
  assert.equal(opened.projectId, project.project_id)
  assert.equal(opened.projectDir, projectDir)
  assert(opened.jobDir.startsWith(join(projectDir, '工作') + '/'), '新任务工作目录与项目不符')
  assert.deepEqual(opened.sources, ['资料/' + source], '展开任务时丢失了初次接单的项目资料')

  const parameters = { session_id: sessionId }
  const brief = z.object({
    job_id: z.literal(opened.jid), revision: z.number().int(),
    brief_budget: z.object({ limit: z.literal(16 * 1024) }),
  }).parse(await workspace.call('resume_session', parameters))
  assert.equal(brief.revision, 1, '首次接单不应推进任务修订')

  const jobFile = join(state, 'jobs', opened.jid, 'job.json')
  const bindingFile = join(state, 'sessions', createHash('sha256').update(sessionId).digest('hex') + '.json')
  const baseline = await Promise.all([readFile(jobFile), readFile(bindingFile)])
  const retried = await workspace.open(request)
  assert.deepEqual(retried, opened, '重试未复用同一个任务及资料')
  assert.deepEqual(await readdir(join(state, 'jobs')), [opened.jid], '重试创建了额外任务')

  // Start with a fresh adapter, as when Desktop restarts. Restore is keyed by the saved session identity.
  const reader = new StandardWorkspace(workspace.root, launcher)
  const restored = await reader.resumeSession(sessionId)
  assert.equal(restored?.jid, opened.jid)
  assert.equal(restored?.projectId, opened.projectId)
  assert.equal(restored?.jobDir, opened.jobDir)
  assert.equal(restored?.projectDir, opened.projectDir)
  assert.equal(await reader.resumeSession('session-' + randomUUID()), undefined, '未绑定会话得到了别的任务')

  const legacyFile = join(state, 'local-work', 'graphs.json')
  await mkdir(dirname(legacyFile), { recursive: true, mode: 0o700 })
  const legacy = JSON.stringify({ schema: 1, graphs: {}, agents: {} })
  await writeFile(legacyFile, legacy, { flag: 'wx', mode: 0o600 })
  const graphs = new CoreWorkGraphs(reader, legacyFile)
  assert.equal(await graphs.findGraph(opened.jid), undefined, '未制定计划的任务产生了流程图')
  assert.deepEqual(await graphs.migrateLegacy({ checkOnly: true, jid: opened.jid }), {
    imported: [], existing: [], pending: [], tasks: [], missingLegacy: [opened.jid],
  })
  assert.deepEqual(await Promise.all([readFile(jobFile), readFile(bindingFile)]), baseline, '读回改动了任务或会话绑定')
  assert.equal(await readFile(legacyFile, 'utf8'), legacy, '读回改动了旧账本')
  console.log(JSON.stringify({ checked: true, briefBudget: brief.brief_budget.limit, job: opened.jid,
    revision: brief.revision, retryReusedJob: true, resumeReadOnly: true, plan: 'absent' }))
}

verify().catch(error => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
