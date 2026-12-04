import { schedulePass } from './schedule-pass.ts'
import { access, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { OfficeBridge, type SettingState } from '../../src/office/bridge.ts'
import { OfficeEngine, currentWorkVersions, type Dispatch, type OfficeTask, type StepSpec } from '../../src/office/engine.ts'
import { OfficeFiles } from '../../src/office/files.ts'
import { OfficeHost } from '../../src/office/host.ts'
import { OfficeLedger } from '../../src/office/ledger.ts'

const executor = { kind: 'bridge', agentId: 'fixture', provider: 'local-fixture', model: 'fixture-model', reasoningEffort: 'high' } as const
const choice = { provider: executor.provider, model: executor.model, reasoning_effort: executor.reasoningEffort }

async function withBridge(mode: string, test: (fixture: Awaited<ReturnType<typeof createFixture>>) => Promise<void>) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'aiws-bridge-mcp-contract-'))
  try { await test(await createFixture(root, mode)) }
  finally { await rm(root, { recursive: true, force: true }) }
}

async function createFixture(root: string, mode: string) {
  const server = join(root, 'mcp-fixture.mjs')
  const files = new OfficeFiles(join(root, 'office'))
  const identity = { taskId: 'JOB-2000', stepId: 'produce', attemptId: 'produce-1' }
  const dispatch: Dispatch = {
    identity, outputLocation: files.outputLocation(identity), materials: [], artifacts: [], reviewArtifacts: [],
    step: { id: 'produce', title: 'Fixture', instructions: 'Copy a fixture', executor, dependencies: [], materials: [],
      outputs: [{ key: 'proof', kind: 'file', filename: 'proof.txt' }] },
  }
  const state: SettingState = { enabled: [executor.agentId], checks: {} }
  const create = () => new OfficeBridge(files, {
    async read() { return structuredClone(state) },
    async update(write) { write(state) },
  }, server)
  const attempt = files.attempt(identity)
  const observed = join(attempt, 'bridge-state', 'delegate.jsonl')
  const status = join(attempt, 'bridge-state', 'status')
  await writeFile(server, `
    import { createInterface } from 'node:readline';
    import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const mode = ${JSON.stringify(mode)};
    const protocol = mode.startsWith('codex-') ? 'codex-app-server' : 'exec';
    const checkpointSupport = mode === 'checkpoints';
    const choice = ${JSON.stringify(choice)};
    const home = process.env.AGENT_BRIDGE_HOME;
    const number = 't_fixture1';
    const directory = join(home, 'tasks', number);
    const ledger = join(directory, 'record.json');
    const write = (id, value) => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result:{content:[{type:'text',text:JSON.stringify(value)}]}})+'\\n');
    let checked = false;
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method,params} = JSON.parse(line);
      if (method === 'initialize') {
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result:{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'bridge-fixture',version:'1'}}})+'\\n');
        continue;
      }
      if (method !== 'tools/call') continue;
      const args = params.arguments;
      if (params.name === 'list_agents') {
        checked = true;
        const supported = mode !== 'legacy' && (mode !== 'changed-capability' || home.includes('bridge-discovery'));
        const verifiedFiles = mode === 'verified-files' || (mode === 'changed-files' && home.includes('bridge-discovery'));
        write(id,{agents:mode === 'absent-agent' ? [] : [{agent:'fixture',label:'Fixture',available:true,protocol:'exec',
          file_capabilities: verifiedFiles ? [{capability:'xlsx-read-write',verified:true,evidence_id:'fixture.xlsx.1'}] : [],
          ...(supported ? {exact_configuration:{version:1,fail_closed:mode !== 'falls-back',configurations:[choice],
            ...(checkpointSupport ? {checkpoints:1} : {})}} : {})}]});
      } else if (params.name === 'delegate_task') {
        const config = args.configuration;
        mkdirSync(home,{recursive:true});
        appendFileSync(join(home,'delegate.jsonl'),JSON.stringify({config,checked,timeout:args.timeout_ms})+'\\n');
        if (mode === 'reject' || !checked || config?.version !== 1 || config?.policy !== 'require') {
          write(id,{status:'not_started',code:'configuration_rejected',request_id:config?.request_id});
          continue;
        }
        const receipt = {version:1,provider:config.provider,model:config.model,reasoning_effort:config.reasoning_effort,
          request_id:config.request_id,protocol,verified:true,defaulted:false,evidence_id:'fixture.request.1',
          ...(protocol === 'codex-app-server' ? {verified_at:'2026-01-01T01:00:30Z',verification_stage:'before_prompt'} : {}),
          ...(checkpointSupport && config.checkpoints===1 ? {checkpoints:1} : {})};
        if (mode === 'model-mismatch') receipt.model = 'different-model';
        if (mode === 'defaulted') receipt.defaulted = true;
        if (mode === 'wrong-request') receipt.request_id = 'b'.repeat(64);
        const record = {task_id:number,agent:args.agent,cwd:args.cwd,protocol,
          accepted_at:'2026-01-01T01:00:00Z',execution_configuration:mode === 'missing-proof' ? undefined : receipt};
        mkdirSync(directory,{recursive:true});
        writeFileSync(ledger,JSON.stringify(record));
        writeFileSync(join(args.cwd,'outputs','proof.txt'),'bridge fixture bytes');
        writeFileSync(join(args.cwd,'outputs','step-result.json'), JSON.stringify({outputs:[{key:'proof',location:'proof.txt'}]}));
        if (checkpointSupport && config.checkpoints === 1) {
          const output = join(args.cwd,'outputs');
          const checkpoint = {eventId:'first',baseWorkVersionId:null,output:{key:'proof',location:'proof.txt'},covered:['B'],evidence:['R02']};
          const event = {version:1,run_id:number,request_id:config.request_id,evidence_id:receipt.evidence_id,checkpoint};
          writeFileSync(join(output,'.office-checkpoint-first.tmp'),JSON.stringify(event));
          renameSync(join(output,'.office-checkpoint-first.tmp'),join(output,'office-checkpoint-first.json'));
          writeFileSync(join(output,'office-checkpoint-forged.json'),JSON.stringify({...event,evidence_id:'wrong',checkpoint:{...checkpoint,eventId:'forged'}}));
          writeFileSync(join(output,'.office-checkpoint-uncommitted.tmp'),JSON.stringify({...event,checkpoint:{...checkpoint,eventId:'uncommitted'}}));
        }
        if (mode === 'lost-receipt') process.exit(0);
        write(id,{task_id:number});
      } else if (params.name === 'task_status') {
        const record = JSON.parse(readFileSync(ledger,'utf8'));
        const statusFile = join(home,'status');
        const status = existsSync(statusFile) ? readFileSync(statusFile,'utf8')
          : ['model-mismatch', 'defaulted', 'wrong-request', 'missing-proof'].includes(mode) ? 'succeeded' : 'starting';
        const lostProof = status === 'succeeded-without-proof';
        const change = !status.includes('starting') && mode === 'codex-rerouted' ? {
          kind:'model_rerouted',request_id:record.execution_configuration.request_id,observed_at:'2026-01-01T01:01:01Z',
          from_model:'fixture-model',to_model:'routed-model',diagnostic:'private raw diagnostic',
        } : !status.includes('starting') && mode === 'codex-settings-change' ? {
          kind:'settings_changed',request_id:record.execution_configuration.request_id,observed_at:'2026-01-01T01:01:01Z',
          changed_fields:['reasoning_effort'],diagnostic:'private raw diagnostic',
        } : undefined;
        write(id,{...record,status:lostProof ? 'succeeded' : status,started_at:status==='starting' ? undefined : '2026-01-01T01:01:00Z',
          execution_configuration:lostProof ? undefined : record.execution_configuration,configuration_change:change});
      }
    }
  `)
  return { create, bridge: create(), dispatch, files, server, work: await files.prepare(dispatch), observed, status }
}

it('preserves old agent settings and independently saves, reads back, and clears freeform work tags', async () => {
  await withBridge('verified-files', async ({ files, server }) => {
    const check = { state: 'connected', at: '2026-12-01T23:00:00Z', protocol: '官方 CLI' } as const
    const oldState = { enabled: ['fixture', 'uninstalled'], checks: { fixture: check } }
    await writeFile(join(files.root, 'agents.json'), JSON.stringify(oldState))
    const ledger = new OfficeLedger(files.root)
    const create = () => new OfficeBridge(files, { read: () => ledger.settings(), update: change => ledger.editSettings(change) }, server)
    const bridge = create()
    expect((await bridge.list()).find(agent => agent.id === 'fixture')?.workTags).toBeUndefined()

    await Promise.all([
      bridge.setAgentTags('fixture', [' 表格复核 ', '英文、中文改写', '', '表格复核']),
      create().setAgentTags('uninstalled', ['表格复核']),
      bridge.set('uninstalled', false),
    ])
    expect(await ledger.settings()).toEqual({
      enabled: ['fixture'], checks: oldState.checks,
      workTags: { fixture: ['表格复核', '英文、中文改写'], uninstalled: ['表格复核'] },
    })
    expect(await create().list()).toMatchObject([
      { id: 'fixture', enabled: true, available: true, check, workTags: ['表格复核', '英文、中文改写'] },
      { id: 'uninstalled', enabled: false, available: false, workTags: ['表格复核'] },
    ])

    await bridge.setAgentTags('uninstalled', [])
    await bridge.setAgentTags('fixture', [' '])
    expect(await create().list()).toMatchObject([{ id: 'fixture', enabled: true, available: true, check }])
    expect(await ledger.settings()).toEqual({ enabled: ['fixture'], checks: oldState.checks })
  })
})

it.each(['legacy', 'falls-back', 'changed-capability', 'absent-agent'])('does not submit work to a mock adapter without a fresh fail-closed declaration (%s)', async mode => {
  await withBridge(mode, async ({ bridge, dispatch, work, observed }) => {
    await expect(bridge.start(dispatch, work)).resolves.toMatchObject({ state: 'not-started' })
    await expect(access(observed)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

it('requires fresh adapter evidence for the actual file capabilities declared by the step', async () => {
  await withBridge('verified-files', async ({ bridge, dispatch, work }) => {
    expect((await bridge.list())[0]?.fileCapabilities).toEqual([{ capability: 'xlsx-read-write', evidenceId: 'fixture.xlsx.1' }])
    await expect(bridge.eligibility(executor, false, ['xlsx-read-write'])).resolves.toMatchObject({ available: true })
    await expect(bridge.eligibility(executor, false, ['pdf-ocr'])).resolves.toMatchObject({ available: false,
      reason: expect.stringContaining('pdf-ocr') })
    dispatch.step.fileCapabilities = ['xlsx-read-write']
    await expect(bridge.start(dispatch, work)).resolves.toMatchObject({ state: 'accepted', actual: {
      fileCapabilities: [{ capability: 'xlsx-read-write', evidenceId: 'fixture.xlsx.1' }],
    } })
  })
  await withBridge('changed-files', async ({ bridge, dispatch, work, observed }) => {
    dispatch.step.fileCapabilities = ['xlsx-read-write']
    await expect(bridge.start(dispatch, work)).resolves.toMatchObject({ state: 'not-started', reason: expect.stringContaining('文件处理能力') })
    await expect(access(observed)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

it('locks the exact model and distinguishes accepted and running receipts from a mock subprocess', async () => {
  await withBridge('verified', async ({ bridge, dispatch, files, work, status, observed }) => {
    const options = await bridge.list()
    expect(options[0]?.executionConfigurations).toEqual([{ provider: executor.provider, model: executor.model, reasoningEffort: executor.reasoningEffort }])
    await expect(bridge.eligibility({ ...executor, reasoningEffort: 'medium' })).resolves.toMatchObject({ available: false })
    await expect(bridge.eligibility({ ...executor, model: 'Astra' })).resolves.toMatchObject({ available: false })
    dispatch.step.bridgeTimeoutSeconds = 3600
    const started = await bridge.start(dispatch, work)
    expect(started).toMatchObject({ state: 'accepted', acceptedAt: '2026-01-01T01:00:00Z',
      actual: { runId: 't_fixture1', model: executor.model, reasoningEffort: 'high', configEvidence: 't_fixture1/fixture.request.1' } })
    expect('actual' in started && started.actual.startedAt).toBeUndefined()
    const launch = JSON.parse((await readFile(observed, 'utf8')).trim())
    expect(launch).toEqual({ checked: true, timeout: 3_600_000, config: { ...choice, version: 1, policy: 'require', request_id: expect.stringMatching(/^[a-f0-9]{64}$/u) } })
    await writeFile(status, 'running')
    await expect(bridge.inspect(dispatch)).resolves.toMatchObject({ state: 'running', actual: { startedAt: '2026-01-01T01:01:00Z' } })
    await writeFile(status, 'succeeded')
    const done = await bridge.inspect(dispatch)
    expect(done.state).toBe('succeeded')
    if (done.state !== 'succeeded') throw new Error('mock success receipt missing')
    const registered = await files.register(dispatch, done.outputs![0]!)
    await expect(readFile(registered.location, 'utf8')).resolves.toBe('bridge fixture bytes')
  })
})

it('recognizes the strict Codex app-server receipt without treating it as ordinary exec', async () => {
  await withBridge('codex-app-server', async ({ bridge, dispatch, work, status }) => {
    const started = await bridge.start(dispatch, work)
    expect(started).toMatchObject({ state: 'accepted', actual: { connection: 'Codex App Server',
      model: executor.model, reasoningEffort: 'high', configEvidence: 't_fixture1/fixture.request.1',
      configVerifiedAt: '2026-01-01T01:00:30Z', configVerificationStage: 'before_prompt' } })
    await writeFile(status, 'succeeded')
    await expect(bridge.inspect(dispatch)).resolves.toMatchObject({ state: 'succeeded', actual: {
      connection: 'Codex App Server', model: executor.model, reasoningEffort: 'high',
    } })
  })
})

it.each([['codex-rerouted', '模型改道（fixture-model → routed-model）'], ['codex-settings-change', '推理强度发生变化']])(
  'reports the bounded Codex configuration change even when the adapter returns success (%s)', async (mode, description) => {
    await withBridge(mode, async ({ bridge, dispatch, work, status }) => {
      await bridge.start(dispatch, work)
      await writeFile(status, 'succeeded')
      const result = await bridge.inspect(dispatch)
      expect(result).toMatchObject({ state: 'failed', reason: expect.stringContaining(description),
        actual: { configVerifiedAt: '2026-01-01T01:00:30Z', configVerificationStage: 'before_prompt' },
        outputs: [{ key: 'proof', location: 'proof.txt' }] })
      expect(JSON.stringify(result)).not.toContain('private raw diagnostic')
    })
  })

it.each(['model-mismatch', 'defaulted', 'wrong-request', 'missing-proof'])('keeps partial output when a mock adapter cannot verify its terminal configuration (%s)', async mode => {
  await withBridge(mode, async ({ bridge, dispatch, work }) => {
    const result = await bridge.start(dispatch, work)
    expect(result).toMatchObject({ state: 'failed', actual: { runId: 't_fixture1' }, outputs: [{ key: 'proof', location: 'proof.txt' }] })
    expect('actual' in result && result.actual.configEvidence).toBeUndefined()
  })
})

it('does not substitute a prior accepted configuration for a missing terminal receipt', async () => {
  await withBridge('verified', async ({ bridge, create, dispatch, work, status, observed }) => {
    const started = await bridge.start(dispatch, work)
    if (started.state !== 'accepted') throw new Error('mock did not accept configuration')
    expect(started.actual.configEvidence).toBeTruthy()
    await writeFile(status, 'succeeded-without-proof')
    const restarted = create()
    await expect(restarted.inspect(dispatch, started.actual)).resolves.toMatchObject({ state: 'failed',
      actual: { runId: started.actual.runId }, outputs: [{ key: 'proof', location: 'proof.txt' }] })
    expect((await readFile(observed, 'utf8')).trim().split('\n')).toHaveLength(1)
  })
})

it('reconciles the original mock run on a lost MCP response and never submits a second time', async () => {
  await withBridge('lost-receipt', async ({ bridge, create, dispatch, work, observed }) => {
    const first = await bridge.start(dispatch, work)
    expect(first).toMatchObject({ state: 'accepted', actual: { runId: 't_fixture1' } })
    const restored = create()
    expect(await restored.start(dispatch, work)).toEqual(first)
    expect(await restored.inspect(dispatch)).toEqual(first)
    expect((await readFile(observed, 'utf8')).trim().split('\n')).toHaveLength(1)
  })
})

it('uses an explicit fail-closed rejection from the mock adapter without inventing a run ID', async () => {
  await withBridge('reject', async ({ bridge, dispatch, work }) => {
    await expect(bridge.start(dispatch, work)).resolves.toMatchObject({ state: 'not-started', reason: expect.stringContaining('未启动') })
    await expect(bridge.inspect(dispatch)).resolves.toMatchObject({ state: 'unknown' })
  })
})

it('blocks a checkpoint-dependent source on an adapter that only supports terminal reports', async () => {
  await withBridge('verified', async ({ bridge, dispatch, work, observed }) => {
    await expect(bridge.start({ ...dispatch, requiresCheckpoints: true }, work)).resolves.toMatchObject({
      state: 'not-started', reason: expect.stringContaining('没有声明支持在途检查点'),
    })
    await expect(access(observed)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

it('consumes the first authenticated mock Bridge batch in flight and replays the single receipt', async () => {
  await withBridge('checkpoints', async ({ bridge: initialBridge, create, dispatch: fixture, files }) => {
    let bridge = initialBridge
    let state: OfficeTask | undefined
    const offer = (dispatch: Dispatch): NonNullable<Parameters<OfficeBridge['inspect']>[2]> =>
      (actual, input) => host['recordCheckpoint'](dispatch, actual, input)
    const step = (id: string, options: Partial<StepSpec>): StepSpec => ({
      id, title: id, instructions: id, executor: { kind: 'dsh', provider: 'fixture', model: 'native', reasoningEffort: 'low' },
      dependencies: [], materials: [], outputs: [], ...options,
    })
    const engine = new OfficeEngine({
      async load() { return structuredClone(state) },
      async compareAndSwap(_id, revision, next) {
        if ((state?.revision ?? null) !== revision) return false
        state = structuredClone(next)
        return true
      },
    }, {
      async available(dispatch) {
        if (dispatch.step.executor.kind === 'bridge') return bridge.eligibility(dispatch.step.executor, dispatch.requiresCheckpoints)
        return { available: true }
      },
      async start(dispatch) {
        const work = await files.prepare(dispatch)
        if (dispatch.step.executor.kind === 'bridge') return bridge.start(dispatch, work, offer(dispatch))
        const bytes = await readFile(join(work.cwd, work.inputs[0]!.path), 'utf8')
        return { state: 'succeeded', actual: { provider: 'dsh', runId: 'maker', agentId: 'fixture-native',
          modelProvider: 'fixture', model: 'native', reasoningEffort: 'low', configEvidence: 'fixture.maker.1' },
        outputs: [{ key: 'table', text: bytes }] }
      },
      inspect(dispatch, prior) { return bridge.inspect(dispatch, prior, offer(dispatch)) },
    }, files)
    const host = Object.assign(Object.create(OfficeHost.prototype), { engine, schedule: () => undefined }) as OfficeHost
    const task = await engine.create({ id: fixture.identity.taskId, projectId: 'PRJ-2000', sessionId: 'fixture', requestId: 'first',
      intent: 'Work from the first recorded batch.', planOnly: false })
    const formal = { stepId: 'formal', key: 'table' }
    await engine.savePlan(task.id, task.revision, { reason: 'Partial results unlock the preview', delivery: { mode: 'draft', outputs: [formal] }, steps: [
      fixture.step,
      step('preview', { workFor: formal, checkpointInputs: [{ stepId: 'produce', key: 'proof', covered: ['B'] }], outputs: [{ key: 'table', kind: 'text' }] }),
      step('formal', { dependencies: ['produce'], inputs: [{ stepId: 'produce', key: 'proof' }], outputs: [{ key: 'table', kind: 'text' }] }),
    ] })
    const started = await schedulePass(engine, task.id)
    const source = started.steps.find(node => node.spec.id === 'produce')!.attempts[0]!
    expect(source).toMatchObject({ state: 'accepted', dispatch: { requiresCheckpoints: true } })
    expect(started.workVersions).toBeUndefined()
    await writeFile(join(files.attempt(source.dispatch.identity), 'bridge-state', 'status'), 'running')
    await schedulePass(engine, task.id, { launch: false })
    const working = await schedulePass(engine, task.id)
    expect(working.steps.find(node => node.spec.id === 'produce')?.attempts.at(-1)?.state).toBe('running')
    expect(working.steps.find(node => node.spec.id === 'formal')?.attempts).toEqual([])
    const [version] = currentWorkVersions(working)
    expect(version).toMatchObject({ covered: ['B'], evidence: ['R02'] })
    await expect(readFile(version!.artifact.location, 'utf8')).resolves.toBe('bridge fixture bytes')
    const receiptPath = join(source.dispatch.outputLocation, 'office-checkpoint-receipt-first.json')
    const receipt = JSON.parse(await readFile(receiptPath, 'utf8'))
    expect(receipt).toMatchObject({ recorded: true, eventId: 'first', disposition: 'candidate' })
    bridge = create()
    const replay = await schedulePass(engine, task.id, { launch: false })
    expect(replay.workVersions?.filter(entry => entry.artifact.attemptId === source.dispatch.identity.attemptId)).toHaveLength(1)
    expect(JSON.parse(await readFile(receiptPath, 'utf8'))).toEqual(receipt)
  })
})
