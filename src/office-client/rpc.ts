import type { ClientConnectionRpc, ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import { useSyncExternalStore } from 'react'
import type { OfficeAgent, TaskSnapshot } from './contract.ts'

export type OfficeConnection = Pick<ConnectionHandle, 'rpc' | 'state' | 'generation' | 'isLoopback'>

export function useOfficeConnection(connection: OfficeConnection) {
  const state = useSyncExternalStore(connection.state.subscribe, connection.state.getSnapshot)
  const generation = useSyncExternalStore(connection.generation.subscribe, connection.generation.getSnapshot)
  return { generation, offline: state === 'disconnected' || state === 'connecting' }
}

export class OfficeRpcError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

async function call<T>(rpc: ClientConnectionRpc, method: string, args: object, signal: AbortSignal): Promise<T> {
  const result = await rpc.call('/api', `aiwsOffice/${method}`, { args }, signal)
  if (!result.ok) throw new OfficeRpcError(result.error.code, result.error.message)
  return result.value as T
}

export const officeRpc = {
  snapshot: (rpc: ClientConnectionRpc, sessionId: string, signal: AbortSignal, fresh = false) =>
    call<TaskSnapshot>(rpc, 'snapshot', fresh ? { sessionId, fresh } : { sessionId }, signal),
  listAgents: (rpc: ClientConnectionRpc, signal: AbortSignal) =>
    call<OfficeAgent[]>(rpc, 'listAgents', {}, signal),
  setAgent: (rpc: ClientConnectionRpc, id: string, enabled: boolean, signal: AbortSignal) =>
    call<boolean>(rpc, 'setAgent', { id, enabled }, signal),
  setAgentTags: (rpc: ClientConnectionRpc, id: string, tags: string[], signal: AbortSignal) =>
    call<boolean>(rpc, 'setAgentTags', { id, tags }, signal),
  probeAgent: (rpc: ClientConnectionRpc, id: string, signal: AbortSignal) =>
    call<boolean>(rpc, 'probeAgent', { id }, signal),
  openFile: (rpc: ClientConnectionRpc, sessionId: string, id: string, signal: AbortSignal) =>
    call<boolean>(rpc, 'openFile', { sessionId, id }, signal),
}
