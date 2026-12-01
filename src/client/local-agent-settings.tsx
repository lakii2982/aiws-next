import { useCallback, useEffect, useRef, useState } from 'react'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { LocalAgent } from '../workmode/flow-remote.ts'
import { workModeRpc, WorkModeRpcError } from './workmode-rpc.ts'
import styles from './work-flow.css?raw'

const credentials = {
  'env-key': '发现环境变量凭据',
  'saved-login': '发现本地登录凭据',
  likely: '发现本地配置',
  unknown: '未确认本地凭据',
}

export function LocalAgentSettings({ connection, onStartWork }: { connection: ConnectionHandle; onStartWork?: () => void }) {
  const [agents, setAgents] = useState<LocalAgent[]>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const active = useRef<AbortController>()

  const update = useCallback(async (agent?: LocalAgent, probe = false) => {
    if (active.current || !connection.isLoopback) return
    const operation = new AbortController()
    active.current = operation
    setPending(true)
    setError(undefined)
    setNotice(undefined)
    let saved = false
    try {
      const signal = AbortSignal.any([operation.signal, AbortSignal.timeout(40_000)])
      if (agent) saved = await workModeRpc.setAgent(connection.rpc, agent.id, !agent.enabled, signal)
      const list = await workModeRpc.listAgents(connection.rpc, probe, signal)
      if (operation.signal.aborted) return
      setAgents(list)
      if (agent) {
        const updated = list.find(item => item.id === agent.id)
        if (!saved || updated?.enabled !== !agent.enabled) throw new Error('代理配置尚未确认，请检查连接后重试。')
        setNotice(agent.enabled ? `已移除 ${agent.name}` : `已添加 ${agent.name}`)
      }
      if (probe) setNotice('已检查 CLI 版本和本地凭据。')
    } catch (failure) {
      if (operation.signal.aborted) return
      const message = failure instanceof WorkModeRpcError && failure.code === 'aiws-flow/local-owner-required'
        ? '请在本机 DSH 桌面管理代理。'
        : failure instanceof Error ? failure.message : '连接失败'
      setError(saved ? `配置已提交，回读失败。 ${message}` : message)
    } finally {
      if (active.current === operation) {
        active.current = undefined
        setPending(false)
      }
    }
  }, [connection])

  useEffect(() => {
    void update()
    return () => {
      active.current?.abort()
      active.current = undefined
    }
  }, [update])

  return <section className="awf awf-settings" aria-label="本地代理">
    <style>{styles}</style>
    {onStartWork && <header className="awf-work-entry">
      <h2>AI Workspace</h2>
      <p className="awf-note">交给工作主控一项任务。打开该会话顶部的「任务流程图」查看计划、执行与交付。</p>
      <button className="awf-action" type="button" onClick={onStartWork}>进入工作主控</button>
    </header>}
    <header className="awf-settings-header"><div>
      <h2>本地代理</h2>
      <p className="awf-note">通过 Agent Bridge 发现本机代理。添加后可接收新步骤，移除会停止新派工，在途工作和历史可继续查看。</p>
    </div>
      {connection.isLoopback && <button className="awf-action" type="button" title="检查 CLI 版本和本地凭据"
        onClick={() => { void update(undefined, true) }} disabled={pending}>
        {pending ? '处理中…' : '检查连接'}
      </button>}
    </header>
    {!connection.isLoopback && <p className="awf-note">请在本机 DSH 桌面管理代理。</p>}
    {error && <p className="awf-note" role="alert">{error}</p>}
    {notice && <p className="awf-note" role="status">{notice}</p>}
    {agents && <ul className="awf-agent-list">
      {agents.map(agent => <li key={agent.id}>
        <div><strong>{agent.name}</strong><p>{agent.protocol} · {agent.available ? '已发现 CLI' : '离线'} · {agent.enabled ? '已添加' : '未添加'}</p>
          {'credential' in agent && agent.credential && <p>{agent.version ?? '未能读取 CLI 版本'} · {credentials[agent.credential]}</p>}
        </div>
        <button className="awf-action" type="button" aria-label={`${agent.enabled ? '移除' : '添加'} ${agent.name}`}
          disabled={pending || Boolean(error) || (!agent.enabled && !agent.available)} onClick={() => { void update(agent) }}>
          {agent.enabled ? '移除' : '添加'}
        </button>
      </li>)}
    </ul>}
    {agents?.length === 0 && !error && <p className="awf-note">Agent Bridge 暂未发现可列出的代理。</p>}
  </section>
}
