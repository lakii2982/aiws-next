import { useEffect, useState, useSyncExternalStore } from 'react'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { FlowSnapshot } from '../workmode/flow-remote.ts'
import { WorkFlowGraph } from './work-flow-graph.tsx'
import { workModeRpc, WorkModeRpcError } from './workmode-rpc.ts'
import styles from './work-flow.css?raw'

const REFRESH_INTERVAL = 3_000
const RETRY_INTERVAL = 5_000
const REQUEST_TIMEOUT = 10_000

type ReadState = { snapshot?: FlowSnapshot; error?: string; unavailable?: boolean }

function useTaskFlow(connection: ConnectionHandle, sessionId: SessionId) {
  const [result, setResult] = useState<ReadState>({})
  const [retry, setRetry] = useState(0)
  const connectionState = useSyncExternalStore(connection.state.subscribe, connection.state.getSnapshot)
  useEffect(() => {
    if (connectionState === 'disconnected' || connectionState === 'connecting') return
    const lifetime = new AbortController()
    let timeout: ReturnType<typeof setTimeout> | undefined
    const read = async () => {
      try {
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(REQUEST_TIMEOUT)])
        const snapshot = await workModeRpc.snapshot(connection.rpc, sessionId, signal)
        if (lifetime.signal.aborted) return
        setResult({ snapshot })
        timeout = setTimeout(read, REFRESH_INTERVAL)
      } catch (error) {
        if (lifetime.signal.aborted) return
        const code = error instanceof WorkModeRpcError ? error.code : undefined
        if (code === 'aiws-flow/not-controller') {
          setResult({ unavailable: true })
          // The selected preset can change in this session while the view is open.
          timeout = setTimeout(read, RETRY_INTERVAL)
          return
        }
        const denied = code === 'remote-access/denied' || code === 'gateway/permission-denied'
        const message = denied ? '当前账号无权读取此会话的任务。'
          : code === 'aiws-flow/setup' && error instanceof Error ? error.message
          : '任务流程图暂时无法同步。'
        setResult(previous => ({ error: message, snapshot: denied ? undefined : previous.snapshot }))
        timeout = setTimeout(read, RETRY_INTERVAL)
      }
    }
    void read()
    return () => { lifetime.abort(); clearTimeout(timeout) }
  }, [connection, connectionState, sessionId, retry])
  const offline = connectionState === 'disconnected' || connectionState === 'connecting'
  return { ...result, error: offline ? 'DSH 连接已断开，正在等待重连。' : result.error, retry: () => setRetry(value => value + 1) }
}

export function WorkFlowView({ connection, sessionId }: { connection: ConnectionHandle; sessionId: SessionId }) {
  const { snapshot: flow, error, unavailable, retry } = useTaskFlow(connection, sessionId)
  const task = flow?.state === 'bound' ? flow : undefined
  const delivered = task?.snapshot.files?.filter(file => file.delivered) ?? []
  return <section className="awf" aria-label="任务流程图">
    <style>{styles}</style>
    <header className="awf-header">
      <h2>{task?.snapshot.title ?? '任务流程图'}</h2>
      {task && <p>{task.jid} · {task.snapshot.status}{task.snapshot.version > 0 && ` · v${task.snapshot.version}`}
        {task.snapshot.nodes.length > 0 && ` · 共 ${task.snapshot.nodes.length} 步`}</p>}
    </header>
    {error && <div className="awf-notice" role="status"><p>{error}{flow && ' 当前显示上次同步的内容。'}</p>
      <button className="awf-action" type="button" onClick={retry}>重新读取</button></div>}
    {unavailable && !error && <p className="awf-note">请在「AI Workspace 工作主控」会话中查看任务流程图。</p>}
    {!flow && !error && !unavailable && <p className="awf-note" role="status">正在读取当前会话的任务…</p>}
    {flow?.state === 'unbound' && <p className="awf-note">当前会话尚未接单。可在对话中描述要办理的工作，或提供已有任务号。</p>}
    {task && (!task.snapshot.nodes.length
      ? <p className="awf-note">{task.snapshot.version === 0 ? '正在等待计划。' : '计划中还没有步骤。'}</p>
      : <WorkFlowGraph key={task.jid} snapshot={task.snapshot} />)}
    {delivered.length > 0 && <details><summary>已交付文件</summary><ul className="awf-detail-list">
      {delivered.map(file => <li key={file.ref}>{file.name} · <code>{file.sha256}</code></li>)}
    </ul></details>}
  </section>
}
