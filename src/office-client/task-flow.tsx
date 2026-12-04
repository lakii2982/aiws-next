import { useEffect, useId, useRef, useState } from 'react'
import type { FlowTask, FlowWorkResult, TaskSnapshot } from './contract.ts'
import { hasConfirmedRun, isArchived, TaskGraph } from './graph.tsx'
import { CoverageDetails, Details, FileList, formatTime, MaterialList, Records, statusLabel, Timestamp, type OpenFile } from './presentation.tsx'
import { officeRpc, OfficeRpcError, type OfficeConnection } from './rpc.ts'
import { Button, Muted, Notice, OfficeSurface, Toolbar, useOfficeConnection } from './surface.tsx'

const POLL_MS = 3_000
const TIMEOUT_MS = 12_000

type FlowRead = { snapshot?: TaskSnapshot; at?: string; problem?: string }

function readFailure(error: unknown) {
  if (error instanceof OfficeRpcError) {
    if (error.code.endsWith('/not-controller')) return { clear: true, problem: '请在 AI Workspace 工作主控会话中查看任务进度。' }
    if (/denied|not-found|forbidden|unauthorized/u.test(error.code)) return { clear: true, problem: '当前账号无法读取该会话的任务。' }
    if (error.code.endsWith('/setup')) return { clear: false, problem: error.message }
  }
  return { clear: false, problem: '任务暂时无法同步。' }
}

function deliveryLabel({ grade, state }: FlowTask['deliveries'][number]) {
  return `${grade === 'draft' ? '初稿' : '正式版'} · ${statusLabel(state === 'pending' ? 'prepared' : state)}`
}

function useSnapshot(connection: OfficeConnection, sessionId: string) {
  const { generation, offline } = useOfficeConnection(connection)
  const [result, setResult] = useState<FlowRead>({})
  const [refresh, setRefresh] = useState(0)
  const requestedRefresh = useRef(refresh)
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

function WorkResult({ result, openFile, inspectStep }: {
  result: FlowWorkResult; openFile: OpenFile; inspectStep: (id: string) => void
}) {
  const title = useId()
  const [selectedId, select] = useState('')
  const history = result.history ?? []
  const historical = history.find(version => version.id === selectedId)
  const version = historical ?? result.current
  const stepId = version?.stepId || result.stepId
  const stepButton = stepId && <Button onClick={() => inspectStep(stepId)}>查看制作步骤</Button>
  const openVersion: OpenFile = (id, signal) => {
    // Keep the clicked version selected if a newer snapshot arrives during the open.
    if (version?.file.id === id) select(version.id)
    return openFile(id, signal)
  }
  return <section className="aiws-office-work-result" aria-labelledby={title}>
    <header>
      <h3 id={title}>{result.title}</h3>
      {result.priority && <span className="aiws-office-priority">当前优先</span>}
    </header>
    {result.focus && <p>{result.focus}</p>}
    {history.length > 0 && <label className="aiws-office-version-choice">
      工作版本
      <select className="aiws-office-button" value={historical?.id ?? ''} onChange={event => select(event.currentTarget.value)}>
        <option value="">{result.current ? '当前工作版本' : '暂无当前工作版本'}</option>
        {history.map(previous => <option key={previous.id} value={previous.id}>
          历史 · {previous.at ? `${formatTime(previous.at)} · ` : ''}{previous.file.name} · {previous.id.slice(0, 12)}
        </option>)}
      </select>
    </label>}
    {version ? <>
      {history.length === 0 && <p className="aiws-office-work-label">当前工作版本</p>}
      <div key={version.id} className="aiws-office-work-version">
        <FileList files={[version.file]} openFile={openVersion} />
        {version.at && <Muted>登记于 <Timestamp at={version.at} /></Muted>}
        <CoverageDetails {...version} />
        {version.reason && <p>{version.reason}</p>}
        {version.stepId && stepButton}
      </div>
    </> : <Muted>尚无可打开的当前工作版本。</Muted>}
    {result.pending?.length ? <div className="aiws-office-work-pending"><strong>当前待核</strong>
      <ul>{result.pending.map((item, index) => <li key={index}>{item}</li>)}</ul>
    </div> : null}
    {!version?.stepId && stepButton}
  </section>
}

type TaskView = { kind: 'results' } | { kind: 'graph'; stepId?: string }

function TaskDetails({ task, openFile }: { task: FlowTask; openFile: OpenFile }) {
  const [chosen, choose] = useState<TaskView>()
  const graphButton = useRef<HTMLButtonElement>(null)
  const viewId = useId()
  const { steps, materials, deliveries, workResults, planHistory, planRevision, planReason } = task
  const resultsVisible = workResults !== undefined && chosen?.kind !== 'graph'
  function inspectStep(stepId: string) {
    choose({ kind: 'graph', stepId })
    graphButton.current?.focus()
  }
  const names = new Map(steps.map(step => [step.id, step.title]))
  const planVersions = planHistory.filter(plan => plan.revision !== planRevision).sort((left, right) => right.revision - left.revision)
  if (planRevision !== undefined) {
    const stepIds = steps.filter(step => !isArchived(step)).map(step => step.id)
    planVersions.unshift({ revision: planRevision, reason: planReason, stepIds })
  }
  const attempts = steps.flatMap(step => step.attempts)
  const accepted = attempts.filter(attempt => attempt.runId && !attempt.startedAt && attempt.state === 'accepted').length
  const confirmed = attempts.filter(attempt => attempt.runId && hasConfirmedRun(attempt)).length
  const unresolved = attempts.some(attempt => attempt.state === 'conflicting' ||
    (!attempt.startedAt && (attempt.state === 'submitting' || attempt.state === 'unknown')))
  const lastReceipt = deliveries.at(-1)
  return <>
    <div className="aiws-office-task-facts" aria-label="任务状态">
      <span><strong>{task.projectName ?? task.projectId}</strong></span>
      <span>任务 <code>{task.id}</code></span>
      <span>{statusLabel(task.phase)}</span>
      {planRevision !== undefined && <span>计划 v{planRevision}</span>}
      <span>{unresolved ? '已确认运行' : '实际运行'} {confirmed} 次</span>
      {accepted > 0 && <span>已受理待执行 {accepted} 次</span>}
      {unresolved && <span>有启动状态待核实</span>}
    </div>
    {lastReceipt && !resultsVisible && <Notice aria-label="最近一条历史回执">
      <strong>历史回执</strong> · {deliveryLabel(lastReceipt)}
      {lastReceipt.files.length > 0 && ` · ${lastReceipt.files.map(file => file.name).join('、')}`}
    </Notice>}
    {task.waiting && <Notice>{task.waiting}</Notice>}
    {workResults && <div className="aiws-office-view-switch" role="group" aria-label="任务视图">
      <Button aria-pressed={resultsVisible} aria-controls={viewId} onClick={() => choose({ kind: 'results' })}>工作成果</Button>
      <Button ref={graphButton} aria-pressed={!resultsVisible} aria-controls={viewId} onClick={() => choose({ kind: 'graph' })}>流程图</Button>
    </div>}
    <div id={viewId}>
      {resultsVisible ? (workResults.length ? <div className="aiws-office-work-results">
        {workResults.map(result => <WorkResult key={result.key} result={result} openFile={openFile} inspectStep={inspectStep} />)}
      </div> : <Muted>尚无可打开的工作版本。</Muted>) : (
        steps.length ? <TaskGraph task={task} openFile={openFile} initialStep={chosen?.kind === 'graph' ? chosen.stepId : undefined} />
          : <Muted>等待制定计划。</Muted>
      )}
    </div>
    {materials.length > 0 && <Details summary={`材料与版本 · ${materials.length}`}><MaterialList materials={materials} /></Details>}
    {(planHistory.length > 0 || planReason) && <Details summary={`计划调整 · ${planVersions.length}`}><ol className="aiws-office-plan-timeline">
      {planVersions.map(plan => <li key={plan.revision} className="aiws-office-plan-event">
        <div className="aiws-office-plan-marker" aria-hidden="true" />
        <div className="aiws-office-plan-content"><strong>{plan.revision === planRevision ? '当前计划' : '计划'} v{plan.revision}</strong>
          {plan.reason && <span>{plan.reason}</span>}
          <span>{plan.stepIds.map(id => names.get(id) ?? id).join('、') || '暂无步骤'}</span>
        </div>
      </li>)}
    </ol></Details>}
    {deliveries.length > 0 && <Details open summary={`交付记录 · ${deliveries.length}`}><Records>
      {deliveries.map(delivery => <li key={delivery.id}>
        <strong>{deliveryLabel(delivery)}</strong>
        {delivery.at && <span>{formatTime(delivery.at)}</span>}
        {delivery.conversationId && <span>原会话 <code>{delivery.conversationId}</code></span>}
        {delivery.review && <span>复核 {delivery.review.split('、').map(statusLabel).join('、')}</span>}
        {delivery.reason && <span>{delivery.reason}</span>}
        {delivery.pending?.length ? <span>待确认 {delivery.pending.join('；')}</span> : null}
        <FileList files={delivery.files} openFile={openFile} />
      </li>)}
    </Records></Details>}
  </>
}

function SessionFlow({ connection, sessionId }: { connection: OfficeConnection; sessionId: string }) {
  const { snapshot, problem, at, refresh, offline } = useSnapshot(connection, sessionId)
  return <OfficeSurface kind="flow" aria-label="任务进度">
    <Toolbar>
      <div><h2>{snapshot?.state === 'bound' ? snapshot.task.title : '任务进度'}</h2>
        {at && <Muted>最近同步 <Timestamp at={at} /></Muted>}
      </div>
      <Button onClick={refresh} disabled={offline}>刷新</Button>
    </Toolbar>
    {problem && <Notice role="status">{problem}{snapshot && ' 正在显示上次同步的记录。'}</Notice>}
    {!snapshot && !problem && <Muted role="status">正在读取当前会话的任务…</Muted>}
    {snapshot?.state === 'unbound' && <Muted>当前会话尚未接单。请在对话中交办，或提供已有任务号继续。</Muted>}
    {snapshot?.state === 'unsupported' && <Muted>{snapshot.message ?? '此会话的历史任务暂时无法显示。'}</Muted>}
    {snapshot?.state === 'awaiting-project' && <div><p>{snapshot.message ?? '请在对话中确认这项工作的所属项目。'}</p>
      {snapshot.projects.length > 0 && <Records>{snapshot.projects.map(project =>
        <li key={project.id}>{project.name} · <code>{project.id}</code></li>)}</Records>}
      {snapshot.materials.length > 0 && <Details open summary="本次材料"><MaterialList materials={snapshot.materials} /></Details>}
    </div>}
    {snapshot?.state === 'bound' && <TaskDetails key={snapshot.task.id} task={snapshot.task}
      openFile={(id, signal) => officeRpc.openFile(connection.rpc, sessionId, id, signal)} />}
  </OfficeSurface>
}

export function TaskFlow({ connection, sessionId }: { connection: OfficeConnection; sessionId: string }) {
  return <SessionFlow key={sessionId} connection={connection} sessionId={sessionId} />
}
