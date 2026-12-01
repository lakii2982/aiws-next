import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AgentModel, modelSelectionProjectionDefinition, type ModelSelection, type ModelSelectionProjectionState } from '@deepseek-ai/dsh-agent'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel } from '../src/app/role-models.ts'

const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })

function fixture() {
  const ctx = new Context(); contexts.push(ctx)
  const resolve = vi.fn(async value => value)
  const flush = vi.fn(async () => {})
  ctx.reflect.provide('llm', { resolveCallConfig: resolve })
  ctx.reflect.provide('sessionPersistence', { flush })
  const session = Session.create(SessionId('role-model'))
  const hostDefault = { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') }
  const readSelection = () => session.snapshotEvents().reduce<ModelSelectionProjectionState>(
    modelSelectionProjectionDefinition.apply, { lastUsed: null, pending: null },
  )
  const agent = { session, model: new AgentModel(readSelection, session, hostDefault) }
  const record = (selection: ModelSelection) => session.append('request/header', { header: { config: selection }, reason: 'initial' })
  return { ctx, agent, hostDefault, resolve, flush, record }
}

it('seeds the native per-session model before its first request and leaves the host default intact', async () => {
  const { ctx, agent, hostDefault, record, flush } = fixture()
  const route = { provider: 'worker-provider', model: 'worker-model' }
  await initializeRoleModel(ctx, agent, route)
  const selected = agent.model.current()
  expect(selected).toEqual(route)
  expect(agent.session.snapshotEvents()).toContainEqual(expect.objectContaining({ type: 'model/selection', data: route }))
  expect(flush).toHaveBeenCalledOnce()
  record(selected!)
  expect(agent.model.current()).toEqual(route)
  expect(hostDefault).toEqual({ provider: 'host', model: 'default', reasoningEffort: 'high' })
})

it('uses a later explicit selection for the next step without changing the captured route', async () => {
  const { ctx, agent } = fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one' })
  const previous = agent.model.current()
  const manual = { provider: 'manual', model: 'two', reasoningEffort: ReasoningEffortId('low') }
  agent.model.select(manual)
  expect(previous).toEqual({ provider: 'worker', model: 'one' })
  expect(agent.model.current()).toEqual(manual)
})

it('keeps an explicit selection made while the role model is resolving', async () => {
  const { ctx, agent, resolve, flush } = fixture()
  const role = { provider: 'worker', model: 'one' }
  const pending = Promise.withResolvers<ModelSelection>()
  resolve.mockReturnValueOnce(pending.promise)
  const seed = initializeRoleModel(ctx, agent, role)
  const manual = { provider: 'manual', model: 'two' }
  agent.model.select(manual)
  pending.resolve(role)
  await seed
  expect(agent.model.current()).toEqual(manual)
  expect(flush).not.toHaveBeenCalled()
})

it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async kind => {
  const { ctx, agent, record, resolve, flush } = fixture()
  const existing = { provider: 'existing', model: 'keep' }
  if (kind === 'header') record(existing)
  else agent.model.select(existing)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
  expect(flush).not.toHaveBeenCalled()
  expect(agent.model.current()).toEqual(existing)
})

it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, hostDefault, resolve } = fixture()
  await initializeRoleModel(ctx, agent, null)
  expect(agent.model.current()).toEqual(hostDefault)
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
})
