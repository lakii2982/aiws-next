import { access as fileAccess, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { OfficeBridge } from '../../src/office/bridge.ts'
import type { SettingState } from '../../src/office/bridge.ts'
import type { Dispatch } from '../../src/office/engine.ts'
import { OfficeFiles, pinFile, sha256 } from '../../src/office/files.ts'

const requireLaunch = process.env.AIWS_OFFICE_BRIDGE_REQUIRE_LAUNCH === '1'
const enabled = requireLaunch || process.env.AIWS_OFFICE_BRIDGE_SMOKE === '1'

it('does not treat a stale probe as a dispatch gate', async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), 'aiws-office-bridge-probe-'))
  const files = new OfficeFiles(join(scratch, 'office'))
  const settings: SettingState = { enabled: ['opencode'], checks: {
    opencode: { state: 'unavailable', at: new Date().toISOString(), version: '2.1.4', message: '旧探测失败' },
  } }
  const bridge = new OfficeBridge(files, {
    async read() { return structuredClone(settings) },
    async update(change: (state: SettingState) => void) { change(settings) },
  })
  const discovery = vi.spyOn(bridge as any, 'discovery').mockResolvedValue([{
    agent: 'opencode', label: 'OpenCode', available: true, binary: '/usr/bin/false', protocol: 'acp', version: '2.1.4',
  }])
  try {
    await expect(bridge.available('opencode')).resolves.toEqual({ available: true })
    expect(discovery).toHaveBeenCalledOnce()
    await expect(bridge.available('kimi')).resolves.toMatchObject({ available: false })
    expect(discovery).toHaveBeenCalledOnce()
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

it.skipIf(!enabled)('checks the real Bridge gate and starts only an explicitly verified configuration', async () => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), 'aiws-office-bridge-'))
  const evidence = process.env.AIWS_OFFICE_BRIDGE_KEEP === '1'
  const agent = process.env.AIWS_OFFICE_BRIDGE_AGENT || 'codex'
  const expectedProtocol = process.env.AIWS_OFFICE_BRIDGE_EXPECT_PROTOCOL ?? (agent === 'codex' ? 'Codex App Server' : undefined)
  const provider = process.env.AIWS_OFFICE_BRIDGE_PROVIDER
  const model = process.env.AIWS_OFFICE_BRIDGE_MODEL
  const reasoningEffort = process.env.AIWS_OFFICE_BRIDGE_REASONING_EFFORT
  const proof = 'indigo umbrella'
  const files = new OfficeFiles(join(scratch, 'office'))
  const material = join(files.root, 'materials', 'reference.txt')
  const identity = { taskId: 'bridge-smoke', stepId: 'extract', attemptId: 'extract-1' }
  const settings: SettingState = { enabled: [agent], checks: {} }
  const access = {
    async read() { return structuredClone(settings) },
    async update(change: (state: SettingState) => void) { change(settings) },
  }
  const bridge = new OfficeBridge(files, access)
  try {
    if (evidence) console.info(`Bridge live fixture ${scratch}`)
    await pinFile(material, Buffer.from(proof))
    const dispatch: Dispatch = {
      identity,
      step: {
        id: 'extract', title: 'Isolated live smoke', executor: { kind: 'bridge', agentId: agent, provider, model, reasoningEffort },
        instructions: [
          'Run this single shell command in the assigned work directory:',
          `cp inputs/1/reference.txt outputs/evidence.txt && printf '%s' '{"summary":"input copied","outputs":[{"key":"evidence","location":"evidence.txt"}]}' > outputs/step-result.json`,
          'On success send DONE immediately. Use no other tools or files.',
        ].join('\n'),
        materials: ['reference'], dependencies: [],
        outputs: [{ key: 'evidence', kind: 'file', filename: 'evidence.txt' }],
        bridgeTimeoutSeconds: 240,
      },
      materials: [{
        id: 'reference', name: 'reference.txt', source: 'path', reference: material,
        status: 'available', version: sha256(proof), location: material,
      }],
      artifacts: [], reviewArtifacts: [], outputLocation: files.outputLocation(identity),
    }
    const work = await files.prepare(dispatch)
    const eligible = await bridge.eligibility(dispatch.step.executor)
    if (!eligible.available) {
      await expect(bridge.start(dispatch, work)).resolves.toMatchObject({ state: 'not-started' })
      await expect(fileAccess(join(files.attempt(identity), 'bridge-submitted'))).rejects.toMatchObject({ code: 'ENOENT' })
      if (evidence) console.info(`Bridge smoke blocked with zero submissions. ${eligible.reason}`)
      if (requireLaunch) throw new Error(`A real Bridge launch was required. ${eligible.reason}`)
      return
    }
    if (expectedProtocol) {
      await bridge.probe(agent)
      const observedConnection = agent === 'codex' ? '官方 CLI' : expectedProtocol
      expect(settings.checks[agent]).toMatchObject({ state: 'connected', protocol: observedConnection })
    }
    const launched = await bridge.start(dispatch, work)
    expect(['accepted', 'running', 'succeeded'], 'actual launch').toContain(launched.state)
    if (!('actual' in launched)) throw new Error('Bridge returned no actual run identity')
    const originalRun = launched.actual.runId
    const runs = join(files.attempt(identity), 'bridge-state', 'tasks')
    expect(await readdir(runs), 'actual execution ledger').toEqual([originalRun])
    if (evidence) console.info(`Bridge actual run ${originalRun}`)
    const restored = new OfficeBridge(files, access)
    const reconnected = await restored.inspect(dispatch)
    expect(reconnected).toMatchObject({ actual: { runId: originalRun, agentId: agent } })
    let final = reconnected
    const deadline = performance.now() + 250_000
    while (performance.now() < deadline && (final.state === 'accepted' || final.state === 'running' || final.state === 'unknown')) {
      await setTimeout(1000)
      final = await restored.inspect(dispatch)
    }
    if (final.state !== 'succeeded') {
      throw new Error(`Real Bridge run ended in ${final.state}${'reason' in final ? ': ' + final.reason : ''}`)
    }
    expect(final.actual.runId).toBe(originalRun)
    expect(final.actual.connection).toBeTruthy()
    expect(final.actual).toMatchObject({ modelProvider: provider, model, reasoningEffort, configEvidence: expect.any(String) })
    if (expectedProtocol) expect(final.actual.connection).toBe(expectedProtocol)
    const output = final.outputs?.[0]
    expect(output).toMatchObject({ key: 'evidence', location: 'evidence.txt' })
    const registered = await files.register(dispatch, output!)
    expect(await readFile(registered.location, 'utf8')).toBe(proof)
    expect(registered.sha256).toBe(sha256(proof))
    if (evidence) console.info(`Bridge protocol ${final.actual.connection}, output SHA-256 ${registered.sha256}`)
  } finally {
    if (!evidence) await rm(scratch, { recursive: true, force: true })
  }
}, 285_000)
