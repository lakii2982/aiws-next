import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { afterEach, describe, expect, it } from 'vitest'
import { bundledCore } from '../../src/office/components.ts'
import { CoreError, CoreMcpTransport, CoreOffice, sha256 } from '../../src/office/core.ts'
import type { CoreTransport } from '../../src/office/core.ts'
import type { OfficeTask, StepSpec } from '../../src/office/engine.ts'
import { OfficeHost } from '../../src/office/host.ts'
import { OfficeMaterials } from '../../src/office/materials.ts'

const exec = promisify(execFile)
const roots: string[] = []
async function fixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'next-core-'))
  roots.push(root)
  return root
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

const jid = 'JOB-0001'
const project = { project_id: 'PRJ-0001', name: 'Fixture', path: 'fixtures/PROJECT-001_Fixture' }
const alternative = { project_id: 'PRJ-0002', name: 'Other', path: 'fixtures/PROJECT-002_Other' }
const work = { jid, title: 'fixture work', projectId: project.project_id }
const opened = { sessionId: 'session-1', requestId: 'pending-original-message-1', intent: 'fixture work', newTask: true }
const state = { id: jid, projectId: project.project_id, revision: 1, intent: opened.intent }
const checkpoints: OfficeTask = { ...state, phase: 'awaiting-authorization', requestId: opened.requestId, sessionId: opened.sessionId,
  materials: [], materialHistory: [], steps: [], planHistory: [], receipts: [] }
const officeGraph = (task: OfficeTask) => ({ jid, version: task.revision, events: [{ type: 'aiws-next-office-state-v1', state: task }] })

class TestCore implements CoreTransport {
  bindings = new Map<string, string>()
  requests = new Map<string, string>()
  writes = 0
  revision = 1
  graph: unknown = null
  calls: { op: string; params: Record<string, unknown> }[] = []
  mixed = false
  recoveryMode: 'recovered' | 'no-pending' | 'unresolved' | 'unsupported' | 'lost' = 'recovered'
  loseBinding = false
  loseSave = false
  loseGraph = false
  requireLease = false
  lease?: string
  claims = 0

  async call(op: string, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ op, params })
    const pid = this.requests.get(opened.requestId) ?? project.project_id
    const scope = pid === project.project_id ? project : alternative
    const brief = {
      job_id: jid, title: work.title, revision: this.revision, scope: { project_ids: [pid] },
      directories: [{ project_id: pid, work: `${scope.path}/工作/${jid}` }],
    }
    switch (op) {
      case 'open_work': {
        const selected = [project, alternative].find(row => row.project_id === params.project || row.name === params.project)
        if (params.new_task && selected) {
          const id = String(params.request_id)
          const replayed = this.requests.has(id)
          if (replayed && this.requests.get(id) !== selected.project_id) throw new CoreError('CONFLICT', 'Request ID reused')
          this.requests.set(id, selected.project_id)
          // Real shorter deployments can omit the entire work and binding body.
          return { status: 'work_open', job_id: jid, project_id: selected.project_id, replayed }
        }
        if (params.jid) {
          if (selected && selected.project_id !== pid) throw new CoreError('INVALID_SCOPE', 'Task outside project')
          return { status: 'opened', work: brief, project_id: pid }
        }
        return { status: 'candidates', reason: selected ? 'no_task' : params.project ? 'unknown_project' : 'no_project',
          projects: selected ? [selected] : [project, alternative], session_binding: { state: 'unbound' } }
      }
      case 'list_projects': return { items: [project, alternative] }
      case 'resolve_job':
        if (this.mixed) throw new CoreError('REMOTE_DRIFT', 'Job metadata and payload belong to different revisions')
        return { task: brief }
      case 'resume_session':
        if (!this.bindings.has(String(params.session_id))) throw new CoreError('INVALID_DATA', 'Cannot read session')
        if (this.mixed) throw new CoreError('REMOTE_DRIFT', 'Bound task payload differs from metadata revision')
        return brief
      case 'bind_session':
        this.bindings.set(String(params.session_id), jid)
        if (this.loseBinding) throw new CoreError('TIMEOUT', 'Binding receipt lost')
        return brief
      case 'get_orchestration':
        if (this.mixed) throw new CoreError('REMOTE_DRIFT', 'Remote scalar advanced without the matching payload')
        return { job_id: jid, revision: this.revision, orchestration: this.graph }
      case 'reconcile_job_payload': {
        const bound = this.bindings.get(String(params.session_id))
        if (!bound || (params.jid && params.jid !== bound) || (params.project_id && params.project_id !== pid)) {
          throw new CoreError('INVALID_SCOPE', 'The session does not authorize this task and project')
        }
        if (this.recoveryMode === 'unsupported') throw new CoreError('UNSUPPORTED_CORE', 'Unknown tool')
        if (this.recoveryMode === 'unresolved') return { recovered: [], unresolved: [jid] }
        this.mixed = false
        if (this.recoveryMode === 'lost') throw new CoreError('TIMEOUT', 'Repair receipt lost')
        return { recovered: this.recoveryMode === 'no-pending' ? [] : [bound], unresolved: [] }
      }
      case 'claim_job':
        if (this.lease) throw new CoreError('CLAIMED', 'Already owned')
        if (this.revision !== params.revision) throw new CoreError('CONFLICT', 'Wrong revision')
        this.revision++
        this.claims++
        this.lease = 'fake-core-lease'
        return { job_id: jid, lease: { token: this.lease, expires: Date.now() / 1000 + 120 } }
      case 'save_orchestration':
        if (this.requireLease && (!this.lease || this.lease !== params.lease_token)) throw new CoreError('LEASE_REQUIRED', 'Claim required')
        if (this.revision !== params.revision) throw new CoreError('CONFLICT', 'Wrong revision')
        this.revision++
        if (!this.loseGraph) this.graph = params.plan
        this.writes++
        if (this.loseSave) throw new CoreError('TIMEOUT', 'Write receipt lost')
        return { job_id: jid, revision: this.revision, orchestration: this.graph }
      default: throw new Error(`Unexpected tool: ${op}`)
    }
  }
}

describe('Core office adapter', () => {
  it('reads the exact session and latest locally committed graph for the flow view, including pre-plan tasks', async () => {
    const workspace = await fixture()
    const sessions = join(workspace, '.workspace', 'sessions')
    const jobs = join(workspace, '.workspace', 'jobs', jid)
    await Promise.all([mkdir(sessions, { recursive: true }), mkdir(jobs, { recursive: true })])
    const binding = { schema_version: 1, session_id: opened.sessionId, jid, project_ids: [project.project_id] }
    const bindingFile = join(sessions, sha256(opened.sessionId) + '.json')
    await writeFile(bindingFile, JSON.stringify(binding))
    const job = { schema_version: 1, job_id: jid, revision: 1, title: work.title,
      scope: { project_ids: [project.project_id] } }
    const path = join(jobs, 'job.json')
    await writeFile(path, JSON.stringify(job))
    const core = new CoreOffice<typeof state>({ workspace, launcher: join(workspace, 'missing') })
    try {
      await expect(core.flowSession(opened.sessionId)).resolves.toMatchObject({ ...work, legacy: false, state: undefined })
      const latest = { ...state, revision: 2 }
      await writeFile(path, JSON.stringify({ ...job, revision: 3, orchestration: { jid,
        events: [{ type: 'aiws-next-office-state-v1', state: latest }] } }))
      await expect(core.flowSession(opened.sessionId)).resolves.toMatchObject({ ...work, legacy: false, state: latest })
      await expect(core.flowSession(opened.sessionId, true)).rejects.toMatchObject({ code: 'ENTRY_UNAVAILABLE' })
      await writeFile(bindingFile, JSON.stringify({ ...binding, session_id: 'different-session' }))
      await expect(core.flowSession(opened.sessionId)).rejects.toMatchObject({ code: 'ENTRY_UNAVAILABLE' })
      await writeFile(bindingFile, JSON.stringify({ ...binding, project_ids: [alternative.project_id] }))
      await expect(core.flowSession(opened.sessionId)).rejects.toMatchObject({ code: 'ENTRY_UNAVAILABLE' })
    } finally { core.close() }
  })

  it('keeps candidate discovery read-only and recovers a compact receipt and a lost binding', async () => {
    const transport = new TestCore()
    const core = new CoreOffice({ transport, workspace: await fixture() })
    expect(await core.open(opened)).toMatchObject({ status: 'candidates', projects: [{ id: project.project_id }, { id: alternative.project_id }] })
    expect(transport.requests.size).toBe(0)
    expect(transport.bindings.size).toBe(0)

    transport.loseBinding = true
    expect(await core.open({ ...opened, project: project.name })).toMatchObject({ status: 'opened', task: work, bound: true })
    expect(await core.open({ ...opened, project: project.project_id })).toMatchObject({ status: 'opened', task: work, replayed: true })
    await expect(core.open({ ...opened, project: alternative.name })).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(core.open({ sessionId: 'another-session', intent: 'Continue fixture work', jid, project: alternative.name }))
      .rejects.toMatchObject({ code: 'INVALID_SCOPE' })
    expect(transport.bindings.has('another-session')).toBe(false)
    expect(await core.open({ sessionId: 'another-session', intent: 'Continue fixture work', jid })).toMatchObject({ status: 'opened', task: work })
    expect(await core.session(opened.sessionId)).toMatchObject(work)
    expect(await core.session('another-session')).toMatchObject(work)
    expect(await core.session('never-bound')).toBeUndefined()
  })

  it('persists a required Core lease across adapters and leaves another owner’s lease in place', async () => {
    const transport = new TestCore()
    const workspace = await fixture()
    transport.requireLease = true
    transport.lease = 'external-owner'
    const core = new CoreOffice<typeof state>({ transport, workspace })
    await expect(core.compareAndSwap(jid, null, state)).rejects.toMatchObject({ code: 'CLAIMED' })
    expect(transport.writes).toBe(0)
    transport.lease = undefined
    expect(await core.compareAndSwap(jid, null, state)).toBe(true)
    const restarted = new CoreOffice<typeof state>({ transport, workspace })
    expect(await restarted.compareAndSwap(jid, 1, { ...state, revision: 2 })).toBe(true)
    expect(transport.claims).toBe(1)
  })

  it('uses the Core job revision and detects completion after a lost CAS receipt', async () => {
    const transport = new TestCore()
    const core = new CoreOffice<typeof state>({ transport, workspace: await fixture() })
    expect(await core.load(jid)).toBeUndefined()
    transport.loseSave = true
    expect(await core.compareAndSwap(jid, null, state)).toBe(true)
    expect(await core.load(jid)).toEqual(state)
    expect(await core.compareAndSwap(jid, null, state)).toBe(false)
    transport.revision++ // an independent Core update such as receiving another source
    transport.loseSave = false
    const proposals = [{ ...state, revision: 2, intent: 'one' }, { ...state, revision: 2, intent: 'two' }]
    expect((await Promise.all(proposals.map(next => core.compareAndSwap(jid, 1, next)))).sort()).toEqual([false, true])
    expect(transport.writes).toBe(2)
    expect(proposals).toContainEqual(await core.load(jid))
  })

  it.each(['recovered', 'no-pending'] as const)('reconciles one bound mixed row and verifies its full remote Office graph (%s)', async mode => {
    const transport = new TestCore()
    const core = new CoreOffice({ transport, workspace: await fixture() })
    transport.bindings.set(opened.sessionId, jid)
    transport.mixed = true
    transport.revision = 4
    transport.recoveryMode = mode
    transport.graph = officeGraph(checkpoints)
    await expect(core.session(opened.sessionId)).rejects.toMatchObject({ code: 'REMOTE_DRIFT' })
    await expect(core.flowSession(opened.sessionId, true)).rejects.toMatchObject({ code: 'REMOTE_DRIFT' })
    expect(transport.calls.some(entry => entry.op === 'reconcile_job_payload')).toBe(false)

    await expect(core.reconcileBoundJob({ sessionId: opened.sessionId, jid, projectId: project.project_id }))
      .resolves.toMatchObject({ ...work, revision: 4 })
    expect(transport.calls.filter(entry => entry.op === 'reconcile_job_payload')).toEqual([{
      op: 'reconcile_job_payload', params: { session_id: opened.sessionId, jid, project_id: project.project_id },
    }])
    expect(transport.calls.some(entry => entry.op === 'get_orchestration')).toBe(true)
    expect(await core.load(jid)).toEqual(checkpoints)
    expect(transport.writes).toBe(0)
  })

  it('blocks unbound, mismatched, unresolved and unsupported reconciliations', async () => {
    const transport = new TestCore()
    const core = new CoreOffice({ transport, workspace: await fixture() })
    transport.mixed = true
    await expect(core.reconcileBoundJob({ sessionId: opened.sessionId, jid })).rejects.toMatchObject({ code: 'INVALID_SCOPE' })
    transport.bindings.set(opened.sessionId, jid)
    await expect(core.reconcileBoundJob({ sessionId: opened.sessionId, jid, projectId: alternative.project_id }))
      .rejects.toMatchObject({ code: 'INVALID_SCOPE' })
    transport.recoveryMode = 'unresolved'
    await expect(core.reconcileBoundJob({ sessionId: opened.sessionId, jid })).rejects.toMatchObject({ code: 'REMOTE_DRIFT' })
    transport.recoveryMode = 'unsupported'
    await expect(core.reconcileBoundJob({ sessionId: opened.sessionId, jid })).rejects.toMatchObject({ code: 'UNSUPPORTED_CORE' })
    expect(transport.mixed).toBe(true)
    expect(transport.calls.every(entry => entry.op === 'reconcile_job_payload')).toBe(true)
  })

  it.each(['recovered', 'lost'] as const)('rejects a scalar-only remote read after the reconciliation attempt (%s)', async mode => {
    const transport = new TestCore()
    const core = new CoreOffice({ transport, workspace: await fixture() })
    transport.bindings.set(opened.sessionId, jid)
    transport.mixed = true
    transport.recoveryMode = mode
    transport.revision = 4
    await expect(core.reconcileBoundJob({ sessionId: opened.sessionId, jid })).rejects.toMatchObject({ code: 'WRITE_UNCONFIRMED' })
    expect(transport.calls.filter(entry => entry.op === 'reconcile_job_payload')).toHaveLength(1)
    expect(transport.calls.filter(entry => entry.op === 'get_orchestration')).toHaveLength(1)
  })

  it('confirms a lost reconciliation receipt only against the exact bound graph', async () => {
    const transport = new TestCore()
    const core = new CoreOffice({ transport, workspace: await fixture() })
    transport.bindings.set(opened.sessionId, jid)
    transport.mixed = true
    transport.recoveryMode = 'lost'
    transport.graph = officeGraph(checkpoints)
    await expect(core.reconcileBoundJob({ sessionId: opened.sessionId })).rejects.toMatchObject({ code: 'WRITE_UNCONFIRMED' })
    await expect(core.reconcileBoundJob({ sessionId: opened.sessionId, jid })).resolves.toMatchObject(work)
    expect(await core.load(jid)).toEqual(checkpoints)
  })

  it('does not treat the advanced scalar alone as a successful lost write', async () => {
    const transport = new TestCore()
    const core = new CoreOffice<typeof state>({ transport, workspace: await fixture() })
    transport.loseSave = true
    transport.loseGraph = true
    await expect(core.compareAndSwap(jid, null, state)).rejects.toMatchObject({ code: 'WRITE_UNCONFIRMED' })
    expect(transport.writes).toBe(1)
    expect(transport.calls.filter(entry => entry.op === 'get_orchestration')).toHaveLength(2)
    expect(transport.calls.some(entry => entry.op === 'reconcile_job_payload')).toBe(false)
  })

  it.each([
    ['请继续处理原任务。', {}, { session_id: opened.sessionId }],
    ['请续办 JOB-0001，项目为 Fixture。', { jid }, { session_id: opened.sessionId, jid, project_id: project.project_id }],
    ['查看 JOB-0001 的进度。', { jid }, undefined],
    ['JOB-0001 的当前状态', { jid }, undefined],
    ['JOB-0001', { jid }, undefined],
    ['Do not continue JOB-0001.', { jid }, undefined],
    ['在 Fixture 新建任务。', { project: project.name, newTask: true }, undefined],
  ] as const)('keeps reconciliation within authorized work_open continuation (%s)', async (message, args, authorized) => {
    const transport = new TestCore()
    const core = new CoreOffice({ transport, workspace: await fixture() })
    const track: string[] = []
    const host = Object.assign(Object.create(OfficeHost.prototype), {
      core, sessionWork: new Map(), track: (_agent: Agent, target: string) => track.push(target),
      ledger: {
        session: async () => ({ requests: {}, messages: [{ id: 'resume', text: message, attachments: [] }] }),
        editSession: async () => undefined,
      },
    }) as OfficeHost
    const tools = host.controllerTools({ id: opened.sessionId } as Agent)
    const call = (name: string, input: unknown) => tools.find(tool => tool.name === name)!.execute(input, new AbortController().signal)
    transport.bindings.set(opened.sessionId, jid)
    transport.mixed = true
    transport.graph = officeGraph(checkpoints)
    await expect(call('work_status', { jid })).rejects.toMatchObject({ code: 'REMOTE_DRIFT' })
    expect(transport.calls.some(entry => entry.op === 'reconcile_job_payload')).toBe(false)
    if (authorized) {
      await expect(call('work_open', args)).resolves.toMatchObject({ status: 'opened', jid, graph: { phase: 'awaiting-authorization' } })
      expect(transport.calls.filter(entry => entry.op === 'reconcile_job_payload')).toEqual([{ op: 'reconcile_job_payload', params: authorized }])
      expect(track).toEqual([jid])
    } else {
      await expect(call('work_open', args)).rejects.toMatchObject({ code: 'REMOTE_DRIFT' })
      expect(transport.calls.some(entry => entry.op === 'reconcile_job_payload')).toBe(false)
      expect(track).toEqual([])
    }
    expect(transport.writes).toBe(0)
  })
})

const cli = process.env.AIWS_TEST_CORE_CLI
const mcp = process.env.AIWS_TEST_CORE_MCP
const lockedCore = process.env.AIWS_OFFICE_TEST_LOCKED === '1'
it.skipIf(!lockedCore && (!cli || !mcp))('uses the selected Core MCP release in an isolated workspace', { timeout: 60_000 }, async () => {
  const root = await fixture()
  const workspace = join(root, 'Workspace')
  if (lockedCore) await exec(process.execPath, [bundledCore, '--workspace', workspace, 'init'])
  else await exec(cli!, ['--workspace', workspace, 'init'])
  const transport = new CoreMcpTransport(lockedCore ? bundledCore : mcp!, workspace, 20_000)
  const core = new CoreOffice({ workspace, transport })
  const task: OfficeTask = { ...state, phase: 'awaiting-authorization', requestId: opened.requestId, sessionId: opened.sessionId,
    materials: [], materialHistory: [], steps: [], planHistory: [], receipts: [] }
  try {
    const created = await transport.call('create_project', { name: project.name }) as { project_id: string }
    expect(created.project_id).toBe(project.project_id)
    expect(await core.open(opened)).toMatchObject({ status: 'candidates' })
    const original = await core.open({ ...opened, project: project.name })
    expect(original).toMatchObject({ status: 'opened', task: work, bound: true })
    expect(await core.open({ ...opened, project: project.project_id })).toMatchObject({ status: 'opened', task: work, replayed: true })
    expect(await core.compareAndSwap(jid, null, task)).toBe(true)
    expect(await core.load(jid)).toEqual(task)
    expect(await core.open({ sessionId: 'follow-up', intent: '继续', jid })).toMatchObject({ status: 'opened', task: work })
    expect(await core.session(opened.sessionId)).toMatchObject(work)

    const bytes = Buffer.from([0x50, 0x4b, 0x00, 0x01, 0xf8, 0xff])
    const materials = new OfficeMaterials({ root: join(root, 'materials'), core, attachments: async () => bytes })
    const attachment = await materials.receive({ id: 'a', name: 'fixture.bin', source: 'attachment', reference: 'attachment-1',
      attachment: { sessionId: opened.sessionId, messageId: 'message-1', attachmentId: 'attachment-1' } })
    expect(attachment).toMatchObject({ status: 'available', version: sha256(bytes) })
    const receipt = await materials.fileInProject(jid, project.project_id, attachment)
    expect(await readFile(join(workspace, receipt.path))).toEqual(bytes)
    const projectSource = await core.readProjectFile(project.project_id, '资料/fixture.bin')
    expect(projectSource.bytes).toEqual(bytes)
    const spec: StepSpec = { id: 'prepare', title: '整理材料', instructions: '整理已固定的原始材料', executor: { kind: 'dsh' },
      dependencies: [], materials: [], outputs: [{ key: 'draft', kind: 'file' }] }
    const plan: OfficeTask = { ...task, revision: 2, plan: { revision: 1, reason: '验收流程', stepIds: [spec.id, 'review'] },
      steps: [{ id: spec.id, spec, attempts: [] }, { id: 'review', spec: { ...spec, id: 'review', title: '独立复核',
        dependencies: [spec.id], executor: { kind: 'bridge' }, outputs: [] }, attempts: [] }] }
    expect(await core.compareAndSwap(jid, 1, plan)).toBe(true)
    const graph = await core.get(jid)
    expect(graph.state).toEqual(plan)
    expect(Object.values(graph.graph?.nodes as Record<string, unknown>)).toEqual([
      expect.objectContaining({ title: '整理材料', status: 'ready' }),
      expect.objectContaining({ title: '独立复核', status: 'blocked', dependencies: [expect.any(String)] }),
    ])

    await transport.call('initialize_project_git', { project_id: project.project_id })
    const observed = await core.readProjectFile(project.project_id, '资料/fixture.bin')
    expect(observed.commit).toBeTruthy()
    await writeFile(join(workspace, receipt.path), 'live content has changed')
    const pinned = await core.readProjectFile(project.project_id, '资料/fixture.bin', observed.commit)
    expect(pinned.bytes).toEqual(bytes)
  } finally {
    core.close()
  }
})
