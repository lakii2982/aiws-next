import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { FlowTask, TaskSnapshot } from './contract.ts'
import { isArchived, TaskGraph } from './graph.tsx'
import { FileList, formatTime, MaterialList, statusLabel, type OpenFile } from './presentation.tsx'
import { officeRpc, OfficeRpcError, type OfficeConnection } from './rpc.ts'
import styles from './office.css?raw'

const POLL_MS = 3_000
const TIMEOUT_MS = 12_000

type FlowRead = { snapshot?: TaskSnapshot; at?: string; problem?: string }

function readFailure(error: unknown) {
  if (error instanceof OfficeRpcError) {
    if (error.code.endsWith('/not-controller')) return { clear: true, problem: '请在 AI Workspace 工作主控会话中查看任务流程图。' }
    if (/denied|not-found|forbidden|unauthorized/u.test(error.code)) return { clear: true, problem: '当前账号无法读取该会话的任务。' }
    if (error.code.endsWith('/setup')) return { clear: false, problem: error.message }
  }
  return { clear: false, problem: '任务暂时无法同步。' }
}

function useSnapshot(connection: OfficeConnection, sessionId: string) {
  const state = useSyncExternalStore(connection.state.subscribe, connection.state.getSnapshot)
  const generation = useSyncExternalStore(connection.generation.subscribe, connection.generation.getSnapshot)
  const [result, setResult] = useState<FlowRead>({})
  const [refresh, setRefresh] = useState(0)
  const requestedRefresh = useRef(refresh)
  const offline = state === 'disconnected' || state === 'connecting'
  useEffect(() => {
    if (offline) return
    const lifetime = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async (fresh = false) => {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(fresh ? 30_000 : TIMEOUT_MS)])
      try {
        const snapshot = await officeRpc.snapshot(connection.rpc, sessionId, signal, fresh)
        if (lifetime.signal.aborted) return
        signal.throwIfAborted()
        if (snapshot.sessionId !== sessionId) throw new Error('Unexpected session in task snapshot')
        const at = new Date().toISOString()
        setResult(previous => {
          if (previous.snapshot?.state === 'bound' && snapshot.state === 'bound' &&
            previous.snapshot.task.id === snapshot.task.id && previous.snapshot.task.revision > snapshot.task.revision) return previous
          return { snapshot, at }
        })
      } catch (error) {
        if (lifetime.signal.aborted) return
        const { clear, problem } = readFailure(error)
        setResult(previous => clear ? { problem } : { ...previous, problem })
      } finally {
        if (!lifetime.signal.aborted) timer = setTimeout(() => { void read() }, POLL_MS)
      }
    }
    void read(requestedRefresh.current !== refresh)
    requestedRefresh.current = refresh
    return () => { lifetime.abort(); clearTimeout(timer) }
  }, [connection, offline, generation, refresh, sessionId])
  return {
    ...result,
    problem: offline ? 'DSH 连接已断开，恢复后将自动同步。' : result.problem,
    refresh: () => { setRefresh(value => value + 1) },
    offline,
  }
}

function TaskDetails({ task, openFile }: { task: FlowTask; openFile: OpenFile }) {
  const names = new Map(task.steps.map(step => [step.id, step.title]))
  const planVersions = task.planHistory.filter(plan => plan.revision !== task.planRevision)
    .sort((left, right) => right.revision - left.revision)
  if (task.planRevision !== undefined) {
    const stepIds = task.steps.filter(step => !isArchived(step)).map(step => step.id)
    planVersions.unshift({ revision: task.planRevision, reason: task.planReason, stepIds })
  }
  const attempts = task.steps.flatMap(step => step.attempts)
  const confirmed = attempts.filter(attempt => attempt.runId).length
  const unresolved = attempts.some(attempt => attempt.state === 'conflicting' ||
    (!attempt.runId && (attempt.state === 'submitting' || attempt.state === 'unknown')))
  const lastReceipt = task.deliveries.at(-1)
  return <>
    <div className="aiws-office-task-facts" aria-label="任务状态">
      <span><strong>{task.projectName ?? task.projectId}</strong></span>
      <span>任务 <code>{task.id}</code></span>
      <span>{statusLabel(task.phase)}</span>
      {task.planRevision !== undefined && <span>计划 v{task.planRevision}</span>}
      <span>{unresolved ? '已确认运行' : '实际运行'} {confirmed} 次</span>
      {unresolved && <span>有启动状态待核实</span>}
    </div>
    {lastReceipt && <p className="aiws-office-notice" aria-label="最近一条历史回执">
      <strong>历史回执</strong> · {lastReceipt.grade === 'draft' ? '初稿' : '正式版'} · {statusLabel(lastReceipt.state)}
      {lastReceipt.files.length > 0 && ` · ${lastReceipt.files.map(file => file.name).join('、')}`}
    </p>}
    {task.waiting && <p className="aiws-office-notice">{task.waiting}</p>}
    {task.steps.length ? <TaskGraph task={task} openFile={openFile} /> : <p className="aiws-office-muted">等待制定计划。</p>}
    {task.materials.length > 0 && <details><summary>材料与版本 · {task.materials.length}</summary><MaterialList materials={task.materials} /></details>}
    {(task.planHistory.length > 0 || task.planReason) && <details><summary>计划调整 · {planVersions.length}</summary><ol className="aiws-office-plan-timeline">
      {planVersions.map(plan => <li key={plan.revision} className="aiws-office-plan-event">
        <div className="aiws-office-plan-marker" aria-hidden="true" />
        <div className="aiws-office-plan-content"><strong>{plan.revision === task.planRevision ? '当前计划' : '计划'} v{plan.revision}</strong>
          {plan.reason && <span>{plan.reason}</span>}
          <span>{plan.stepIds.map(id => names.get(id) ?? id).join('、') || '暂无步骤'}</span>
        </div>
      </li>)}
    </ol></details>}
    {task.deliveries.length > 0 && <details open><summary>交付记录 · {task.deliveries.length}</summary><ul className="aiws-office-records">
      {task.deliveries.map(delivery => <li key={delivery.id}>
        <strong>{delivery.grade === 'draft' ? '初稿' : '正式版'} · {statusLabel(delivery.state)}</strong>
        {delivery.at && <span>{formatTime(delivery.at)}</span>}
        {delivery.conversationId && <span>原会话 <code>{delivery.conversationId}</code></span>}
        {delivery.review && <span>复核 {delivery.review.split('、').map(statusLabel).join('、')}</span>}
        {delivery.reason && <span>{delivery.reason}</span>}
        {delivery.pending?.length ? <span>待确认 {delivery.pending.join('；')}</span> : null}
        <FileList files={delivery.files} openFile={openFile} />
      </li>)}
    </ul></details>}
  </>
}

function SessionFlow({ connection, sessionId }: { connection: OfficeConnection; sessionId: string }) {
  const { snapshot, problem, at, refresh, offline } = useSnapshot(connection, sessionId)
  return <section className="aiws-office aiws-office-flow" aria-label="任务流程图">
    <style>{styles}</style>
    <header className="aiws-office-toolbar">
      <div><h2>{snapshot?.state === 'bound' ? snapshot.task.title : '任务流程图'}</h2>
        {at && <p className="aiws-office-muted">最近同步 <time dateTime={at}>{formatTime(at)}</time></p>}
      </div>
      <button className="aiws-office-button" type="button" onClick={refresh} disabled={offline}>刷新</button>
    </header>
    {problem && <p className="aiws-office-notice" role="status">{problem}{snapshot && ' 正在显示上次同步的记录。'}</p>}
    {!snapshot && !problem && <p className="aiws-office-muted" role="status">正在读取当前会话的任务…</p>}
    {snapshot?.state === 'unbound' && <p className="aiws-office-muted">当前会话尚未接单。请在对话中交办，或提供已有任务号继续。</p>}
    {snapshot?.state === 'unsupported' && <p className="aiws-office-muted">{snapshot.message ?? '此会话的历史任务暂时无法显示。'}</p>}
    {snapshot?.state === 'awaiting-project' && <div><p>{snapshot.message ?? '请在对话中确认这项工作的所属项目。'}</p>
      {snapshot.projects.length > 0 && <ul className="aiws-office-records">{snapshot.projects.map(project =>
        <li key={project.id}>{project.name} · <code>{project.id}</code></li>)}</ul>}
      {snapshot.materials.length > 0 && <details open><summary>本次材料</summary><MaterialList materials={snapshot.materials} /></details>}
    </div>}
    {snapshot?.state === 'bound' && <TaskDetails key={snapshot.task.id} task={snapshot.task}
      openFile={(id, signal) => officeRpc.openFile(connection.rpc, sessionId, id, signal)} />}
  </section>
}

export function TaskFlow({ connection, sessionId }: { connection: OfficeConnection; sessionId: string }) {
  return <SessionFlow key={sessionId} connection={connection} sessionId={sessionId} />
}
