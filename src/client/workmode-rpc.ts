import type { ClientConnectionRpc } from '@deepseek-ai/dsh-client-connection/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { FlowSnapshot, LocalAgent } from '../workmode/flow-remote.ts'

/** A Host refusal whose code distinguishes session access, role, and setup failures. */
export class WorkModeRpcError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

/** Use the host's authenticated Connection transport in Desktop and Web. */
async function request<T>(rpc: ClientConnectionRpc, method: string, args: object, signal: AbortSignal): Promise<T> {
  const result = await rpc.call('/api', `aiwsFlow/${method}`, { args }, signal)
  if (!result.ok) throw new WorkModeRpcError(result.error.code, result.error.message)
  return result.value as T
}

export const workModeRpc = {
  snapshot: (rpc: ClientConnectionRpc, sessionId: SessionId, signal: AbortSignal) =>
    request<FlowSnapshot>(rpc, 'snapshot', { sessionId }, signal),
  listAgents: (rpc: ClientConnectionRpc, probe: boolean, signal: AbortSignal) =>
    request<LocalAgent[]>(rpc, 'listAgents', { probe }, signal),
  setAgent: (rpc: ClientConnectionRpc, id: string, enabled: boolean, signal: AbortSignal) =>
    request<boolean>(rpc, 'setAgent', { id, enabled }, signal),
}
