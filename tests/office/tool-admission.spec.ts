import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { ResolvedToolSet, ToolDefinition } from '@deepseek-ai/dsh-tools'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { OfficeHost } from '../../src/office/host.ts'
import { controllerPreset, fixedWorkerScope, sessionRole, workerPreset } from '../../src/office/native.ts'
import { apply } from '../../src/office/plugin.ts'

it('filters controller admission by registered tool identity and preserves ordinary sessions', async () => {
  const definitions = new Map<string, ToolDefinition>(['ask_user_question', 'cua_run_code', 'timeline_read'].map(name =>
    [name, { name, description: 'Localized tool' } as ToolDefinition]))
  const effects: (() => void)[] = []
  const resolve = async (): Promise<ResolvedToolSet> => ({
    dispose: () => undefined,
    view: () => definitions,
  })
  const guards: Array<(invocation: { agent: Agent; name: string; toolSet?: ResolvedToolSet }) => unknown> = []
  const registry = {
    resolve,
    get: (name: string, scope?: Agent, toolSet?: ResolvedToolSet) => (toolSet?.view(scope) ?? definitions).get(name),
    guard: (guard: typeof guards[number]) => guards.push(guard),
  }
  const createAgent = (id: string, agentPreset?: string) => ({
    id, session: { header: { agentPreset, parentSession: id === 'worker' ? 'controller' : undefined } },
    ctx: {
      tools: { register(definition: ToolDefinition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name) } },
      systemPrompt: { section: () => () => undefined },
    },
  }) as unknown as Agent
  const controller = createAgent('controller', controllerPreset)
  const ordinary = createAgent('ordinary')
  const worker = createAgent('worker', workerPreset)
  const agents = [controller, ordinary, worker]
  const evidence = vi.fn()
  const host = vi.spyOn(OfficeHost, 'create').mockResolvedValue({
    restore: async () => undefined, dispose: () => undefined, workerTools: () => [],
    controllerTools: () => [{ name: 'work_status', description: 'Controller status', schema: z.object({}), execute: async () => ({}) }],
    native: { worker: () => ({ dispatch: { step: {} } }), configurationEvidence: evidence },
  } as unknown as OfficeHost)
  const context = {
    agents: { list: () => agents, get: (id: string) => agents.find(agent => agent.id === id) },
    effect: (setup: () => (() => void)) => { effects.push(setup()) },
    on: () => undefined, plugin: () => undefined, get: () => undefined, tools: registry, logger: { warn: () => undefined },
  } as unknown as Context
  try {
    apply(context)
    await vi.waitFor(() => expect(definitions.has('work_status')).toBe(true))
    const select = (agent: Agent) => context.tools.resolve({ agent, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal })
    const selected = await select(controller)
    expect([...selected.view(controller).keys()]).toEqual(['ask_user_question', 'work_status'])
    const unfiltered = await select(ordinary)
    expect(unfiltered.view(ordinary).has('cua_run_code')).toBe(true)
    expect(guards[0]!({ agent: controller, name: 'ask_user_question', toolSet: selected })).toBeUndefined()
    expect(guards[0]!({ agent: controller, name: 'timeline_read', toolSet: selected })).toEqual(expect.any(String))
    expect(guards[0]!({ agent: worker, name: 'cua_run_code' })).toEqual(expect.any(String))
    evidence.mockReturnValue({ runId: 'worker' })
    expect(guards[0]!({ agent: worker, name: 'cua_run_code' })).toBeUndefined()
    definitions.set('work_status', { name: 'work_status' } as ToolDefinition)
    expect(selected.view(controller).has('work_status')).toBe(false)
    expect(guards[0]!({ agent: controller, name: 'work_status' })).toEqual(expect.any(String))
  } finally {
    for (const dispose of effects.reverse()) dispose()
    host.mockRestore()
  }
  expect(registry.resolve).toBe(resolve)
})

it('admits only host-owned tools for a fixed-source worker and denies direct or shadowed calls', async () => {
  const ambient = new Map<string, ToolDefinition>(['bash', 'read_file', 'lark', 'core_write'].map(name => [name, { name } as ToolDefinition]))
  const scoped = new Map<string, ToolDefinition>()
  const guards: Array<(invocation: { agent: Agent; name: string; toolSet?: ResolvedToolSet }) => unknown> = []
  const effects: (() => void)[] = []
  const choices = () => new Map([...ambient, ...scoped])
  const registry = {
    resolve: async (): Promise<ResolvedToolSet> => ({ dispose: () => undefined, view: choices }),
    get: (name: string, agent: Agent, toolSet?: ResolvedToolSet) => (toolSet?.view(agent) ?? choices()).get(name),
    guard: (guard: typeof guards[number]) => guards.push(guard),
  }
  const worker = {
    id: 'fixed-child', session: { header: { agentPreset: workerPreset, parentSession: 'controller' } },
    ctx: { tools: { register(definition: ToolDefinition) { scoped.set(definition.name, definition); return () => scoped.delete(definition.name) } } },
  } as unknown as Agent
  const assignment = { dispatch: { step: {}, artifacts: [{ versionId: 'fixed' }], materials: [], reviewArtifacts: [] } }
  const native = { worker: vi.fn().mockReturnValue(assignment), configurationEvidence: vi.fn().mockReturnValue({ runId: worker.id }) }
  const host = vi.spyOn(OfficeHost, 'create').mockResolvedValue({
    dispose: () => undefined,
    workerTools: () => ['step_read', 'step_office_read'].map(name => ({ name, description: name, schema: z.object({}), execute: async () => ({}) })),
    native,
  } as unknown as OfficeHost)
  const context = {
    agents: { list: () => [worker], get: () => worker },
    effect: (setup: () => (() => void)) => { effects.push(setup()) },
    on: () => undefined, plugin: () => undefined, get: () => undefined, tools: registry, logger: { warn: () => undefined },
  } as unknown as Context
  try {
    apply(context)
    await vi.waitFor(() => expect(scoped.has('step_office_read')).toBe(true))
    const selected = await context.tools.resolve({ agent: worker, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal })
    expect([...selected.view(worker).keys()]).toEqual(['step_read', 'step_office_read'])
    expect(guards[0]!({ agent: worker, name: 'step_office_read', toolSet: selected })).toBeUndefined()
    for (const name of ambient.keys()) expect(guards[0]!({ agent: worker, name })).toEqual(expect.any(String))
    scoped.set('step_office_read', { name: 'step_office_read' } as ToolDefinition)
    expect(selected.view(worker).has('step_office_read')).toBe(false)
    expect(guards[0]!({ agent: worker, name: 'step_office_read' })).toEqual(expect.any(String))
    expect(sessionRole(context, worker.session, 'general')).toBe('worker')
    native.worker.mockReturnValue(undefined)
    expect(guards[0]!({ agent: worker, name: 'step_read' })).toEqual(expect.any(String))
  } finally {
    for (const dispose of effects.reverse()) dispose()
    host.mockRestore()
  }
})

it('preserves ordinary live-source workers and fixes scope for declared Base and review steps', () => {
  expect(fixedWorkerScope({ step: {}, materials: [] } as never)).toBe(false)
  expect(fixedWorkerScope({ step: { inputScope: 'live' }, materials: [{}] } as never)).toBe(false)
  expect(fixedWorkerScope({ step: { baseViews: [{}], inputScope: 'live' } } as never)).toBe(true)
  expect(fixedWorkerScope({ step: {}, reviewArtifacts: [{}] } as never)).toBe(true)
})
