import { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { expect, it, vi } from 'vitest'
import { WorkFlowRemote } from '../../src/workmode/flow-remote.ts'
import { WORK_CONTROLLER_PRESET, type LocalWorkMode } from '../../src/workmode/host.ts'

const controllerId = 'controller-session' as SessionId
const childId = 'child-session' as SessionId
const ordinaryId = 'ordinary-session' as SessionId
const coldId = 'cold-controller-session' as SessionId

async function fixture() {
  const root = new Context()
  const flowSnapshot = vi.fn(async () => ({ state: 'unbound' }))
  const listAgents = vi.fn(async () => [{ id: 'codex', enabled: true, available: true }])
  const setAgent = vi.fn(async () => {})
  const getMode = vi.fn(() => ({ flowSnapshot, listAgents, setAgent }) as unknown as LocalWorkMode)
  const queried = vi.fn()
  const disposeObservation = vi.fn()
  const headers = {
    [controllerId]: { agentPreset: WORK_CONTROLLER_PRESET },
    [childId]: { parentSession: controllerId, agentPreset: WORK_CONTROLLER_PRESET },
    [ordinaryId]: { agentPreset: 'standard' },
  }
  root.reflect.provide('agents', { get: (id: string) => headers[id] ? { session: { header: headers[id] } } : undefined })
  root.reflect.provide('sessionController', {})
  root.reflect.provide('typert', {})
  root.reflect.provide('sessionQuery', {
    observeSession: async (id: string) => {
      queried(id)
      return { header: { agentPreset: 'standard' }, projections: { values: { agentPreset: WORK_CONTROLLER_PRESET } }, [Symbol.dispose]: disposeObservation }
    },
  })
  await root.plugin(WorkFlowRemote, getMode)
  const remote = (principal: string) => root.extend({ invocation: { peer: { principal: { kind: principal } } } }).aiwsFlow
  return { root, remote, flowSnapshot, listAgents, setAgent, getMode, queried, disposeObservation }
}

it('declares a session resource and reads only authorized controller identities without activating a session', async () => {
  const test = await fixture()
  try {
    const api = test.remote('owner')
    const resource = remoteMethods(api).find(method => method.method === 'snapshot')?.resources?.session
    expect(resource?.(controllerId)).toBe(controllerId)
    const signal = new AbortController().signal
    await expect(api.snapshot(childId, signal)).rejects.toMatchObject({ code: 'aiws-flow/not-controller' })
    await expect(api.snapshot(ordinaryId, signal)).rejects.toMatchObject({ code: 'aiws-flow/not-controller' })
    expect(test.getMode).not.toHaveBeenCalled()
    await expect(api.snapshot(controllerId, signal)).resolves.toEqual({ state: 'unbound' })
    await expect(api.snapshot(coldId, signal)).resolves.toEqual({ state: 'unbound' })
    expect(test.queried).toHaveBeenCalledExactlyOnceWith(coldId)
    expect(test.disposeObservation).toHaveBeenCalledOnce()
    expect(test.flowSnapshot.mock.calls).toEqual([[controllerId], [coldId]])
  } finally { await test.root.fiber.dispose() }
})

it('rejects non-owner settings before touching Bridge and validates the mutation wire values', async () => {
  const test = await fixture()
  try {
    await expect(test.remote('guest').listAgents(true)).rejects.toMatchObject({ code: 'aiws-flow/local-owner-required' })
    await expect(test.remote('guest').setAgent('codex', false)).rejects.toMatchObject({ code: 'aiws-flow/local-owner-required' })
    await expect(test.remote('owner').setAgent('codex', 'false' as never)).rejects.toMatchObject({ code: 'gateway/bad-request' })
    expect(test.getMode).not.toHaveBeenCalled()
    await expect(test.remote('owner').listAgents(true)).resolves.toEqual([{ id: 'codex', enabled: true, available: true }])
    expect(test.listAgents).toHaveBeenCalledExactlyOnceWith(true)
    await expect(test.remote('owner').setAgent('codex', false)).resolves.toBe(true)
    expect(test.setAgent).toHaveBeenCalledExactlyOnceWith('codex', false)
  } finally { await test.root.fiber.dispose() }
})
