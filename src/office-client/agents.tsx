import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { normalizeWorkTags, type OfficeAgent } from './contract.ts'
import { capabilityLabel, protocolLabel, Timestamp } from './presentation.tsx'
import { officeRpc, OfficeRpcError, type OfficeConnection } from './rpc.ts'
import { Button, Muted, Notice, OfficeSurface, Toolbar, useOfficeConnection } from './surface.tsx'

const checks = { connected: '连接可用', unavailable: '连接不可用', unverified: '连接待核实' } as const

type Change = { agent: OfficeAgent } & ({ kind: 'eligibility' | 'probe' } | { kind: 'tags'; tags: string[] })

function AgentRow({ agent, disabled, change }: { agent: OfficeAgent; disabled: boolean; change: (action: Change) => Promise<true | undefined> }) {
  const tagsInput = useId()
  const [tagDraft, setTagDraft] = useState<string>()
  const { name, enabled, available, capabilities, workTags, check, preferredProtocol } = agent
  const protocol = check?.protocol ?? agent.protocol
  const eligible = enabled ? '移除' : '添加'
  return <li className="aiws-office-agent">
    <div>
      <h3>{name}</h3>
      <p>{enabled ? '已启用派工' : '未启用派工'} · {available ? '已发现本地入口' : '当前未发现本地入口'}</p>
      {capabilities.length > 0 && <p>适用工作 {capabilities.map(capabilityLabel).join('、')}</p>}
      <p>工作标签 {workTags?.length ? workTags.join('、') : '未设置'}</p>
      {protocol ? <p>使用协议 {protocolLabel(protocol)}</p>
        : preferredProtocol && <p>优先协议 {protocolLabel(preferredProtocol)}</p>}
      <p>{check ? <>{checks[check.state]} · <Timestamp at={check.at} />{check.version && ` · ${check.version}`}</> : '尚无连接检查'}</p>
      {check?.message && <p>{check.message}</p>}
      {tagDraft !== undefined && <form className="aiws-office-agent-tags" onSubmit={async event => {
        event.preventDefault()
        const tags = normalizeWorkTags(tagDraft.split('\n'))
        if (await change({ kind: 'tags', agent, tags })) setTagDraft(undefined)
      }}>
        <label htmlFor={tagsInput}>工作标签（每行一个）</label>
        <textarea id={tagsInput} rows={3} disabled={disabled} value={tagDraft}
          onChange={event => setTagDraft(event.currentTarget.value)} />
        <div className="aiws-office-actions">
          <Button disabled={disabled} onClick={() => setTagDraft(undefined)}>取消</Button>
          <Button type="submit" disabled={disabled} aria-label={`保存 ${name} 的工作标签`}>保存标签</Button>
        </div>
      </form>}
    </div>
    <div className="aiws-office-actions">
      <Button disabled={disabled || tagDraft !== undefined} aria-label={`编辑 ${name} 的工作标签`}
        onClick={() => setTagDraft(workTags?.join('\n') ?? '')}>编辑标签</Button>
      <Button disabled={disabled || (!enabled && !available)} aria-label={`${eligible} ${name}`}
        onClick={() => { void change({ kind: 'eligibility', agent }) }}>{eligible}</Button>
      <Button disabled={disabled} aria-label={`检查 ${name} 的连接`}
        onClick={() => { void change({ kind: 'probe', agent }) }}>检查连接</Button>
    </div>
  </li>
}

export function LocalAgents({ connection, onStartWork }: { connection: OfficeConnection; onStartWork: () => void }) {
  const { generation, offline } = useOfficeConnection(connection)
  const local = connection.isLoopback
  const [agents, setAgents] = useState<OfficeAgent[]>()
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ role: 'alert' | 'status'; message: string }>()
  const operation = useRef<AbortController>()

  const load = useCallback(async (change?: Change): Promise<true | undefined> => {
    if (operation.current || !local || offline) return
    const request = new AbortController()
    operation.current = request
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(change?.kind === 'probe' ? 45_000 : 15_000)])
    setBusy(true)
    setFeedback(undefined)
    let acknowledged = false
    try {
      if (change?.kind === 'eligibility') {
        acknowledged = await officeRpc.setAgent(connection.rpc, change.agent.id, !change.agent.enabled, signal)
      }
      if (change?.kind === 'tags') {
        acknowledged = await officeRpc.setAgentTags(connection.rpc, change.agent.id, change.tags, signal)
      }
      if (change?.kind === 'probe') await officeRpc.probeAgent(connection.rpc, change.agent.id, signal)
      signal.throwIfAborted()
      const next = await officeRpc.listAgents(connection.rpc, signal)
      signal.throwIfAborted()
      setAgents(next)
      if (change) {
        const { id, name, enabled } = change.agent
        const saved = next.find(agent => agent.id === id)
        let message: string
        if (change.kind === 'eligibility') {
          const desired = !enabled
          if (Boolean(saved?.enabled) !== desired) throw new Error('派工资格尚未确认，刷新列表后可再试。')
          message = `${desired ? '已添加' : '已移除'} ${name}。`
        } else if (change.kind === 'tags') {
          const current = saved?.workTags ?? []
          if (current.length !== change.tags.length || current.some((tag, index) => tag !== change.tags[index])) {
            throw new Error('工作标签尚未确认，刷新列表后可再试。')
          }
          message = `已保存 ${name} 的工作标签。`
        } else {
          if (!saved?.check) throw new Error('连接检查结果暂时无法读取。')
          message = `${saved.name} · ${checks[saved.check.state]}`
        }
        setFeedback({ role: 'status', message })
      }
      return true
    } catch (failure) {
      if (request.signal.aborted) return
      const denied = failure instanceof OfficeRpcError && /denied|forbidden|owner-required/u.test(failure.code)
      if (denied) setAgents(undefined)
      const message = denied ? '请在本机 DSH 桌面使用有管理权限的账号。'
        : failure instanceof Error ? failure.message : '代理设置暂时不可用。'
      setFeedback({ role: 'alert', message: acknowledged ? `设置已提交，回读未确认。${message}` : message })
    } finally {
      if (operation.current === request) {
        operation.current = undefined
        setBusy(false)
      }
    }
  }, [connection, local, offline])

  useEffect(() => {
    if (offline || !local) setBusy(false)
    else void load()
    return () => {
      operation.current?.abort()
      operation.current = undefined
    }
  }, [generation, load, local, offline])

  return <OfficeSurface kind="settings" aria-label="本地代理">
    <Toolbar>
      <div><h2>本地代理</h2><Muted>已启用的代理使用本机 CLI 权限，可访问任务目录以外的文件和已登录服务。</Muted></div>
      <Button onClick={onStartWork}>打开工作主控</Button>
    </Toolbar>
    {!local && <Notice>请在本机 DSH 桌面管理代理。</Notice>}
    {local && <>
      <div className="aiws-office-toolbar aiws-office-settings-controls">
        <Muted>{busy ? '正在更新…' : '已移除代理的运行记录可在原任务查看。'}</Muted>
        <Button disabled={busy || offline} onClick={() => { void load() }}>刷新列表</Button>
      </div>
      {offline && <Notice role="status">DSH 连接已断开，恢复后将自动读取设置。</Notice>}
      {feedback && <Notice key={feedback.role} role={feedback.role}>{feedback.message}</Notice>}
      {agents?.length ? <ul className="aiws-office-agent-list">{agents.map(agent =>
        <AgentRow key={agent.id} agent={agent} disabled={busy || offline} change={load} />,
      )}</ul> : agents && <Muted>Agent Bridge 暂未返回可接入的代理。</Muted>}
    </>}
  </OfficeSurface>
}
