import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { FlowAttempt, FlowRunConfiguration, FlowStep, FlowTask } from './contract.ts'
import { Button, CoverageDetails, Details, Facts, FileList, Muted, Records, Timestamp, formatTime, protocolLabel, roleLabel, statusLabel, type OpenFile } from './presentation.tsx'

const CARD_WIDTH = 210
const CARD_HEIGHT = 134
const COLUMN = 264
const ROW = 151
const GUTTER = 14

type Edge = { from: string; to: string; kind: 'dependency' | 'checkpoint' | 'revision' }

function layout(steps: FlowStep[]) {
  const ids = new Set(steps.map(step => step.id))
  const parents = new Map(steps.map(({ id: to, dependencies, checkpointDependencies, retryOf }) => {
    const predecessors = new Set(dependencies)
    const sources = new Set([...predecessors, ...(checkpointDependencies ?? [])])
    const incoming = [...sources].filter(from => from !== retryOf && ids.has(from))
      .map<Edge>(from => ({ from, to, kind: predecessors.has(from) ? 'dependency' : 'checkpoint' }))
    if (retryOf && ids.has(retryOf)) incoming.push({ from: retryOf, to, kind: 'revision' })
    return [to, incoming]
  }))
  const edges = [...parents.values()].flat()
  const depths = new Map<string, number>()
  function depth(id: string, visiting: Set<string>): number {
    const existing = depths.get(id)
    if (existing !== undefined) return existing
    if (visiting.has(id)) return 0
    visiting.add(id)
    const rank = Math.max(0, ...(parents.get(id) ?? []).map(edge => depth(edge.from, visiting) + 1))
    visiting.delete(id)
    depths.set(id, rank)
    return rank
  }
  const rows = new Map<number, number>()
  for (const step of steps) depth(step.id, new Set())
  const channels = new Map(edges.filter(({ from, to }) => depths.get(to)! - depths.get(from)! > 1)
    .map((edge, lane) => [edge, GUTTER + lane * 8]))
  const overhead = channels.size * 8
  const points = new Map(steps.map(step => {
    const column = depths.get(step.id)!
    const row = rows.get(column) ?? 0
    rows.set(column, row + 1)
    return [step.id, { x: GUTTER + column * COLUMN, y: GUTTER + overhead + row * ROW }]
  }))
  const width = 2 * GUTTER + Math.max(0, ...depths.values()) * COLUMN + CARD_WIDTH
  const height = 2 * GUTTER + overhead + Math.max(0, ...rows.values()) * ROW - ROW + CARD_HEIGHT
  const paths = edges.map(edge => {
    const { from, to, kind } = edge
    const start = points.get(from)!
    const end = points.get(to)!
    const x1 = start.x + CARD_WIDTH, y1 = start.y + CARD_HEIGHT / 2
    const x2 = end.x - 4, y2 = end.y + CARD_HEIGHT / 2
    const mid = (x1 + x2) / 2
    const channel = channels.get(edge)
    const d = channel === undefined ? `M${x1} ${y1} C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`
      : `M${x1} ${y1} H${x1 + 12} V${channel} H${x2 - 12} V${y2} H${x2}`
    return { key: `${kind}/${from}/${to}`, kind, d }
  })
  return { paths, points, width, height }
}

function stateTone(state: string) {
  if (['running', 'accepted', 'starting', 'submitting', 'claimed'].includes(state)) return 'progress'
  if (state === 'succeeded' || state === 'completed' || state === 'done') return 'success'
  if (/blocked|fail|unknown|unconfirmed|unavailable|conflict/u.test(state)) return 'attention'
  return 'neutral'
}

function displayedState(step: FlowStep, phase: string) {
  const attempt = step.attempts.at(-1)
  if (step.state === 'blocked' && attempt?.state === 'unknown') {
    return attempt.runId ? 'unknown' : 'start-unknown'
  }
  if (step.state === 'ready' && phase === 'awaiting-authorization') return phase
  if (step.state === 'waiting' && step.inputs.some(input =>
    input.state && ['missing', 'mentioned', 'unavailable', 'invalid'].includes(input.state))) return 'waiting-material'
  return step.state
}

function configurationLabel(config: FlowRunConfiguration) {
  const adapter = config.adapter === 'dsh' ? 'DSH 子代理' : config.adapter === 'bridge' ? '本地代理' : undefined
  const agent = config.agentId !== adapter ? config.agentId : undefined
  return [adapter, agent, [config.modelProvider, config.model].filter(Boolean).join('/'),
    config.reasoningEffort && `推理强度 ${config.reasoningEffort}`].filter(Boolean).join(' · ') || '待核实'
}

const confirmedRunStates = new Set(['running', 'succeeded', 'success', 'completed', 'done'])

export function hasConfirmedRun(attempt: FlowAttempt) {
  return Boolean(attempt.startedAt || confirmedRunStates.has(attempt.state))
}

function AttemptAgent({ attempt }: { attempt: FlowAttempt }) {
  if (!attempt.agent) return null
  return <span title={attempt.agent}>
    {hasConfirmedRun(attempt) ? '实际代理' : '受理入口'} {attempt.agent}{attempt.protocol && ` · ${protocolLabel(attempt.protocol)}`}
  </span>
}

function Attempt({ attempt, openFile }: { attempt: FlowAttempt; openFile: OpenFile }) {
  const { actualConfig, checkpoints, review, sourceReadIssues, troubleshooting } = attempt
  const observedConfiguration = actualConfig?.model || actualConfig?.reasoningEffort || actualConfig?.evidence
  return <li>
    <strong>{statusLabel(attempt.state)}</strong>
    <span>尝试 <code>{attempt.id}</code>{attempt.runId && <> · {hasConfirmedRun(attempt) ? '运行编号' : '入口编号'} <code>{attempt.runId}</code></>}</span>
    <AttemptAgent attempt={attempt} />
    {attempt.selectionReason && <span>选派依据 {attempt.selectionReason}</span>}
    {attempt.routeReason && <span>选用备选入口的原因 {attempt.routeReason}</span>}
    {attempt.requested && <span>请求配置 {configurationLabel(attempt.requested)}</span>}
    {actualConfig && observedConfiguration ? <>
      <span>{actualConfig.verificationStage === 'before_prompt' ? '启动前确认的配置' : '实际配置'} {configurationLabel(actualConfig)}</span>
      {actualConfig.evidence && <span>配置证据 <code>{actualConfig.evidence}</code>
        {actualConfig.verifiedAt && <> · <Timestamp at={actualConfig.verifiedAt} /></>}</span>}
      {!actualConfig.model && <span>实际模型待核实</span>}
      {!actualConfig.reasoningEffort && <span>实际推理强度待核实</span>}
    </> : attempt.runId && <span>实际配置待核实</span>}
    {attempt.claimedAt && <span>认领于 <Timestamp at={attempt.claimedAt} /></span>}
    {attempt.submittedAt && <span>开始提交于 <Timestamp at={attempt.submittedAt} /></span>}
    {attempt.acceptedAt && <span>受理于 <Timestamp at={attempt.acceptedAt} /></span>}
    {attempt.startedAt && <span>开始于 {formatTime(attempt.startedAt)}</span>}
    {attempt.observedAt && <span>最近登记的运行回报 <Timestamp at={attempt.observedAt} /></span>}
    {attempt.endedAt && <span>结束于 {formatTime(attempt.endedAt)}</span>}
    {attempt.cancelable !== undefined && !attempt.endedAt && <span>{attempt.cancelable ? '运行支持取消' : '运行暂不可取消'}</span>}
    {attempt.reason && <span>{attempt.reason}</span>}
    {attempt.summary && <span>{attempt.summary}</span>}
    {sourceReadIssues?.length ? <Details summary={`来源读取异常 · ${sourceReadIssues.length}`}>
      <Records>{sourceReadIssues.map((issue, index) => <li key={index}>
        <strong>{issue.viewId} · 第 {issue.offset + 1} 条起 · {issue.code}</strong>
        <span>{issue.message}</span>
        <span><Timestamp at={issue.at} />
          {issue.retryAfterMs !== undefined && ` · ${issue.retryAfterMs / 1000} 秒后重试`}
          {issue.mismatches !== undefined && ` · ${issue.mismatches} 条状态不符`}</span>
      </li>)}</Records>
    </Details> : null}
    {!!troubleshooting?.length && <Details summary="排障与复算">
      <ol>{troubleshooting.map((issue, index) => <li key={index}>
        <strong>{issue.error}</strong><p>处理　{issue.recovery}</p><p>结果影响　{issue.impact}</p>
      </li>)}</ol>
    </Details>}
    {review && <div className="aiws-office-review">
      <strong>复核结论 · {statusLabel(review.verdict)}</strong>
      {review.version && <p>受检版本 <code>{review.version}</code></p>}
      {!!review.coverage?.length && <Details summary="复核范围与出处">
        <ul>{review.coverage.map((item, index) => <li key={index}><strong>{item.scope}</strong>
          {item.findings.map((finding, pos) => <p key={pos}>{finding.locator} · <code>{finding.versionId}</code></p>)}
          {item.gaps?.map((gap, pos) => <p key={pos}>待核　{gap}</p>)}
        </li>)}</ul>
      </Details>}
      {review.issues.length > 0 && <ul>{review.issues.map((issue, index) =>
        <li key={index}><strong>{issue.item}</strong>{issue.evidence && <p>依据 {issue.evidence}</p>}{issue.action && <p>处理 {issue.action}</p>}</li>,
      )}</ul>}
    </div>}
    {attempt.files.length > 0 && <Details open summary="产物"><FileList files={attempt.files} openFile={openFile} /></Details>}
    {checkpoints?.length ? <Details open summary={`检查点 · ${checkpoints.length}`}>
      <Records ordered>{checkpoints.map(point => <li key={point.id}>
        <strong>{point.summary ?? '已登记检查点'}</strong>
        {point.at && <span>登记于 <Timestamp at={point.at} /></span>}
        <CoverageDetails {...point} />
        {point.file && <FileList files={[point.file]} openFile={openFile} />}
      </li>)}</Records>
    </Details> : null}
  </li>
}

function StepDetail({ step, phase, byId, priority, openFile, onClose }: {
  step: FlowStep; phase: string; byId: ReadonlyMap<string, FlowStep>; priority: boolean; openFile: OpenFile; onClose: () => void
}) {
  const name = (id: string) => byId.get(id)?.title ?? id
  const facts = [
    ['本次点名', step.requestedAgentId === 'native' ? 'DSH 子代理' : step.requestedAgentId || undefined],
    ['计划代理', step.plannedAgent ?? ''],
    ['计划配置', step.requested ? configurationLabel(step.requested) : undefined],
    ['前置步骤', step.dependencies.map(name).join('、') || '无'],
    ['检查点依赖', step.checkpointDependencies?.length ? step.checkpointDependencies.map(name).join('、') : undefined],
    ['返工自', step.retryOf ? name(step.retryOf) : undefined],
    ['后续步骤', step.supersededBy ? name(step.supersededBy) : undefined],
    ['等待或调整原因', step.reason || undefined], ['工作说明', step.instruction || undefined],
  ] as const
  return <aside className="aiws-office-detail" aria-label={`${step.title}详情`}>
    <header className="aiws-office-toolbar"><div><h3>{step.title}</h3>
      <p>{roleLabel(step.role)} · {statusLabel(displayedState(step, phase))}{priority && ' · 当前优先'}</p></div>
      <Button onClick={onClose}>关闭详情</Button></header>
    <Facts entries={facts} />
    {step.inputs.length > 0 && <Details open summary="输入与版本"><Records>
      {step.inputs.map((input, index) => <li key={index}><strong>{input.name}</strong>
        {input.version && <span>版本 <code>{input.version}</code></span>}
        {input.state && <span>{statusLabel(input.state)}</span>}
      </li>)}
    </Records></Details>}
    <Details open summary={`运行记录 · ${step.attempts.length}`}>
      {step.attempts.length ? <Records ordered>
        {step.attempts.map(attempt => <Attempt key={attempt.id} attempt={attempt} openFile={openFile} />)}
      </Records> : <p>尚无运行记录。</p>}
    </Details>
  </aside>
}

function isArchived(step: FlowStep) {
  return step.historical || Boolean(step.supersededBy) ||
    ['withdrawn', 'removed', 'historical', 'superseded'].includes(step.state)
}

export function indexSteps(steps: FlowStep[]) {
  const current: FlowStep[] = [], archived: FlowStep[] = []
  const byId = new Map<string, FlowStep>()
  for (const step of steps) {
    const group = isArchived(step) ? archived : current
    group.push(step)
    byId.set(step.id, step)
  }
  return { current, archived, byId }
}

const MIN_HEIGHT = 140
const MAX_HEIGHT = 2000
const MIN_ZOOM = 0.25
const MAX_ZOOM = 2

function GraphViewport({ width, height, children }: { width: number; height: number; children: ReactNode }) {
  const viewport = useRef<HTMLDivElement>(null)
  const drag = useRef<{ pointer: number; y: number; height: number }>()
  const [manualHeight, setHeight] = useState<number>()
  const [zoom, setZoom] = useState<number | 'fit'>(1)
  const [size, setSize] = useState({ width: 0, height: 0 })
  useLayoutEffect(() => {
    const node = viewport.current!
    const measure = () => setSize({ width: node.clientWidth, height: node.clientHeight })
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  const fit = size.width && size.height ? Math.min(1, size.width / width, size.height / height) : 1
  const scale = zoom === 'fit' ? fit : zoom
  const percent = Math.round(scale * 100)
  const resize = (value: number) => setHeight(Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, value)))
  const adjustZoom = (delta: number) => setZoom(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, scale + delta)))
  return <div className="aiws-office-viewport">
    <div className="aiws-office-zoom" role="group" aria-label="流程图缩放">
      <button type="button" aria-label="缩小" disabled={scale <= MIN_ZOOM}
        onClick={() => adjustZoom(-0.25)}>−</button>
      <button type="button" aria-label="恢复原始大小" title="恢复至 100%" onClick={() => setZoom(1)}>
        {percent || '<1'}%
      </button>
      <button type="button" aria-label="放大" disabled={scale >= MAX_ZOOM}
        onClick={() => adjustZoom(0.25)}>+</button>
      <button type="button" aria-pressed={zoom === 'fit'} onClick={() => setZoom('fit')}>适应窗口</button>
    </div>
    <div ref={viewport} className="aiws-office-graph-scroll" role="region" tabIndex={0} aria-label="任务节点与依赖"
      style={{ height: manualHeight ?? `min(${height}px, 430px, 52vh)` }}>
      <div className="aiws-office-scaled" style={{ width: width * scale, height: height * scale }}>
        <div className="aiws-office-graph" style={{ width, height, transform: `scale(${scale})` }}>{children}</div>
      </div>
    </div>
    <div className="aiws-office-resize" role="separator" tabIndex={0} aria-label="调整流程图高度"
      aria-valuemin={MIN_HEIGHT} aria-valuemax={MAX_HEIGHT} aria-valuenow={manualHeight ?? size.height}
      title="上下拖动调整高度，双击恢复"
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary) return
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { pointer: event.pointerId, y: event.clientY, height: viewport.current!.offsetHeight }
      }}
      onPointerMove={event => {
        const start = drag.current
        if (start?.pointer === event.pointerId) resize(start.height + event.clientY - start.y)
      }}
      onLostPointerCapture={() => { drag.current = undefined }}
      onDoubleClick={() => setHeight(undefined)}
      onKeyDown={event => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
        event.preventDefault()
        resize(viewport.current!.offsetHeight + (event.key === 'ArrowDown' ? 32 : -32))
      }} />
  </div>
}

export function TaskGraph({ task, steps, openFile, initialStep }: {
  task: FlowTask; steps: ReturnType<typeof indexSteps>; openFile: OpenFile; initialStep?: string
}) {
  const { current, archived, byId } = steps
  const marker = useId()
  const [selection, select] = useState(initialStep)
  const [expanded, setExpanded] = useState(() => archived.some(step => step.id === initialStep))
  const { paths, points, width, height } = useMemo(() => layout(current), [current])
  const selected = selection === undefined ? undefined : byId.get(selection)
  const selectedArchived = selected && isArchived(selected)
  const preferred = task.workResults?.find(result => result.priority)
  const priorityStep = preferred?.stepId ?? preferred?.current?.stepId
  function card(step: FlowStep) {
    const point = points.get(step.id)
    const state = displayedState(step, task.phase)
    const attempt = step.attempts.at(-1)
    const showingAttempt = attempt && (attempt.state === state || confirmedRunStates.has(state) || state === 'failed')
    return <button type="button" className="aiws-office-node" key={step.id} aria-pressed={step.id === selection}
      data-tone={stateTone(state)}
      style={point && { left: point.x, top: point.y, width: CARD_WIDTH, height: CARD_HEIGHT }}
      onClick={() => select(step.id === selection ? undefined : step.id)}>
      <span className="aiws-office-node-state">{statusLabel(state)}{step.id === priorityStep && ' · 当前优先'}</span>
      <strong title={step.title}>{step.title}</strong>
      <span title={step.plannedAgent}>计划 {step.plannedAgent}</span>
      {showingAttempt && <AttemptAgent attempt={attempt} />}
    </button>
  }
  const detail = selected && <StepDetail key={selected.id} step={selected} phase={task.phase} byId={byId} priority={selected.id === priorityStep}
    openFile={openFile} onClose={() => select(undefined)} />
  return <>
    {current.length > 0 && <GraphViewport width={width} height={height}>
      <svg className="aiws-office-edges" width={width} height={height} aria-hidden="true">
        <defs><marker id={marker} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" orient="auto">
          <path d="M1 1 L7 4 L1 7" fill="none" stroke="context-stroke" />
        </marker></defs>
        {paths.map(({ key, kind, d }) => <path key={key} data-kind={kind} d={d} markerEnd={`url(#${marker})`} />)}
      </svg>
      {current.map(card)}
    </GraphViewport>}
    {paths.some(path => path.kind !== 'dependency') && <Muted>
      实线为完成依赖。{paths.some(path => path.kind === 'checkpoint') && '点线为检查点依赖。'}
      {paths.some(path => path.kind === 'revision') && '虚线为返工。'}
    </Muted>}
    {!selectedArchived && detail}
    {archived.length > 0 && <section className="aiws-office-archive">
      <button type="button" aria-expanded={expanded} onClick={() => {
        setExpanded(!expanded)
        if (selectedArchived) select(undefined)
      }}>已撤下的任务 · {archived.length}</button>
      {expanded && <>
        <div className="aiws-office-archive-cards">{archived.map(card)}</div>
        {selectedArchived && detail}
      </>}
    </section>}
  </>
}
