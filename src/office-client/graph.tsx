import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { FlowAttempt, FlowRunConfiguration, FlowStep, FlowTask } from './contract.ts'
import { CoverageDetails, FileList, formatTime, protocolLabel, roleLabel, statusLabel, type OpenFile } from './presentation.tsx'

const CARD_WIDTH = 210
const CARD_HEIGHT = 134
const COLUMN = 264
const ROW = 151
const GUTTER = 14

type Edge = { from: string; to: string; kind: 'dependency' | 'checkpoint' | 'revision' }

function layout(steps: FlowStep[]) {
  const byId = new Map(steps.map(step => [step.id, step]))
  const edges: Edge[] = []
  for (const step of steps) {
    const predecessors = new Set(step.dependencies)
    for (const dependency of predecessors) {
      if (dependency !== step.retryOf && byId.has(dependency)) edges.push({ from: dependency, to: step.id, kind: 'dependency' })
    }
    for (const checkpoint of new Set(step.checkpointDependencies)) {
      if (checkpoint !== step.retryOf && !predecessors.has(checkpoint) && byId.has(checkpoint)) {
        edges.push({ from: checkpoint, to: step.id, kind: 'checkpoint' })
      }
    }
    if (step.retryOf && byId.has(step.retryOf)) edges.push({ from: step.retryOf, to: step.id, kind: 'revision' })
  }
  const parents = new Map<string, string[]>()
  for (const edge of edges) parents.set(edge.to, [...(parents.get(edge.to) ?? []), edge.from])
  const depths = new Map<string, number>()
  function depth(id: string, visiting: Set<string>): number {
    const existing = depths.get(id)
    if (existing !== undefined) return existing
    if (visiting.has(id)) return 0
    visiting.add(id)
    const rank = Math.max(0, ...(parents.get(id) ?? []).map(parent => depth(parent, visiting) + 1))
    visiting.delete(id)
    depths.set(id, rank)
    return rank
  }
  const rows = new Map<number, number>()
  for (const step of steps) depth(step.id, new Set())
  const overpasses = edges.filter(edge => depths.get(edge.to)! - depths.get(edge.from)! > 1)
  const overhead = overpasses.length * 8
  const points = new Map(steps.map(step => {
    const column = depths.get(step.id)!
    const row = rows.get(column) ?? 0
    rows.set(column, row + 1)
    return [step.id, { x: GUTTER + column * COLUMN, y: GUTTER + overhead + row * ROW }]
  }))
  const width = 2 * GUTTER + Math.max(0, ...depths.values()) * COLUMN + CARD_WIDTH
  const height = 2 * GUTTER + overhead + Math.max(0, ...rows.values()) * ROW - ROW + CARD_HEIGHT
  return { edges, points, width, height, overpasses }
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
    config.reasoningEffort && `推理强度 ${config.reasoningEffort}`].filter(Boolean).join(' · ')
}

const confirmedRunStates = new Set(['running', 'succeeded', 'success', 'completed', 'done'])

function hasConfirmedRun(attempt: FlowAttempt) {
  return Boolean(attempt.startedAt || confirmedRunStates.has(attempt.state))
}

function AttemptAgent({ attempt }: { attempt: FlowAttempt }) {
  if (!attempt.agent) return null
  return <span title={attempt.agent}>
    {hasConfirmedRun(attempt) ? '实际代理' : '受理入口'} {attempt.agent}{attempt.protocol && ` · ${protocolLabel(attempt.protocol)}`}
  </span>
}

function Attempt({ attempt, openFile }: { attempt: FlowAttempt; openFile: OpenFile }) {
  const review = attempt.review
  const actualConfig = attempt.actualConfig
  const observedConfiguration = actualConfig && (actualConfig.model || actualConfig.reasoningEffort || actualConfig.evidence)
  return <li>
    <strong>{statusLabel(attempt.state)}</strong>
    <span>尝试 <code>{attempt.id}</code>{attempt.runId && <> · {hasConfirmedRun(attempt) ? '运行编号' : '入口编号'} <code>{attempt.runId}</code></>}</span>
    <AttemptAgent attempt={attempt} />
    {attempt.selectionReason && <span>选派依据 {attempt.selectionReason}</span>}
    {attempt.routeReason && <span>选用备选入口的原因 {attempt.routeReason}</span>}
    {attempt.requested && <span>请求配置 {configurationLabel(attempt.requested) || '待核实'}</span>}
    {actualConfig && observedConfiguration ? <>
      <span>{actualConfig.verificationStage === 'before_prompt' ? '启动前确认的配置' : '实际配置'} {configurationLabel(actualConfig) || '待核实'}</span>
      {actualConfig.evidence && <span>配置证据 <code>{actualConfig.evidence}</code>
        {actualConfig.verifiedAt && <> · <time dateTime={actualConfig.verifiedAt}>{formatTime(actualConfig.verifiedAt)}</time></>}</span>}
      {!actualConfig.model && <span>实际模型待核实</span>}
      {!actualConfig.reasoningEffort && <span>实际推理强度待核实</span>}
    </> : attempt.runId && <span>实际配置待核实</span>}
    {attempt.claimedAt && <span>认领于 <time dateTime={attempt.claimedAt}>{formatTime(attempt.claimedAt)}</time></span>}
    {attempt.submittedAt && <span>开始提交于 <time dateTime={attempt.submittedAt}>{formatTime(attempt.submittedAt)}</time></span>}
    {attempt.acceptedAt && <span>受理于 <time dateTime={attempt.acceptedAt}>{formatTime(attempt.acceptedAt)}</time></span>}
    {attempt.startedAt && <span>开始于 {formatTime(attempt.startedAt)}</span>}
    {attempt.observedAt && <span>最近登记的运行回报 <time dateTime={attempt.observedAt}>{formatTime(attempt.observedAt)}</time></span>}
    {attempt.endedAt && <span>结束于 {formatTime(attempt.endedAt)}</span>}
    {attempt.cancelable !== undefined && !attempt.endedAt && <span>{attempt.cancelable ? '运行支持取消' : '运行暂不可取消'}</span>}
    {attempt.reason && <span>{attempt.reason}</span>}
    {attempt.summary && <span>{attempt.summary}</span>}
    {attempt.sourceReadIssues?.length ? <details><summary>来源读取异常 · {attempt.sourceReadIssues.length}</summary>
      <ul className="aiws-office-records">{attempt.sourceReadIssues.map((issue, index) => <li key={index}>
        <strong>{issue.viewId} · 第 {issue.offset + 1} 条起 · {issue.code}</strong>
        <span>{issue.message}</span>
        <span><time dateTime={issue.at}>{formatTime(issue.at)}</time>
          {issue.retryAfterMs !== undefined && ` · ${issue.retryAfterMs / 1000} 秒后重试`}
          {issue.mismatches !== undefined && ` · ${issue.mismatches} 条状态不符`}</span>
      </li>)}</ul>
    </details> : null}
    {!!attempt.troubleshooting?.length && <details><summary>排障与复算</summary>
      <ol>{attempt.troubleshooting.map((issue, index) => <li key={index}>
        <strong>{issue.error}</strong><p>处理　{issue.recovery}</p><p>结果影响　{issue.impact}</p>
      </li>)}</ol>
    </details>}
    {review && <div className="aiws-office-review">
      <strong>复核结论 · {statusLabel(review.verdict)}</strong>
      {review.version && <p>受检版本 <code>{review.version}</code></p>}
      {!!review.coverage?.length && <details><summary>复核范围与出处</summary>
        <ul>{review.coverage.map((item, index) => <li key={index}><strong>{item.scope}</strong>
          {item.findings.map((finding, pos) => <p key={pos}>{finding.locator} · <code>{finding.versionId}</code></p>)}
          {item.gaps?.map((gap, pos) => <p key={pos}>待核　{gap}</p>)}
        </li>)}</ul>
      </details>}
      {review.issues.length > 0 && <ul>{review.issues.map((issue, index) =>
        <li key={index}><strong>{issue.item}</strong>{issue.evidence && <p>依据 {issue.evidence}</p>}{issue.action && <p>处理 {issue.action}</p>}</li>,
      )}</ul>}
    </div>}
    {attempt.files.length > 0 && <details open><summary>产物</summary><FileList files={attempt.files} openFile={openFile} /></details>}
    {attempt.checkpoints?.length ? <details open><summary>检查点 · {attempt.checkpoints.length}</summary>
      <ol className="aiws-office-records">{attempt.checkpoints.map(point => <li key={point.id}>
        <strong>{point.summary ?? '已登记检查点'}</strong>
        {point.at && <span>登记于 <time dateTime={point.at}>{formatTime(point.at)}</time></span>}
        <CoverageDetails {...point} />
        {point.file && <FileList files={[point.file]} openFile={openFile} />}
      </li>)}</ol>
    </details> : null}
  </li>
}

function StepDetail({ step, task, priority, openFile, onClose }: {
  step: FlowStep; task: FlowTask; priority: boolean; openFile: OpenFile; onClose: () => void
}) {
  const name = (id: string) => task.steps.find(candidate => candidate.id === id)?.title ?? id
  return <aside className="aiws-office-detail" aria-label={`${step.title}详情`}>
    <header className="aiws-office-toolbar"><div><h3>{step.title}</h3>
      <p>{roleLabel(step.role)} · {statusLabel(displayedState(step, task.phase))}{priority && ' · 当前优先'}</p></div>
      <button className="aiws-office-button" type="button" onClick={onClose}>关闭详情</button></header>
    <dl className="aiws-office-facts">
      {step.requestedAgentId && <><dt>本次点名</dt><dd>{step.requestedAgentId === 'native' ? 'DSH 子代理' : step.requestedAgentId}</dd></>}
      <dt>计划代理</dt><dd>{step.plannedAgent}</dd>
      {step.requested && <><dt>计划配置</dt><dd>{configurationLabel(step.requested) || '待核实'}</dd></>}
      <dt>前置步骤</dt><dd>{step.dependencies.map(name).join('、') || '无'}</dd>
      {step.checkpointDependencies?.length ? <><dt>检查点依赖</dt><dd>{step.checkpointDependencies.map(name).join('、')}</dd></> : null}
      {step.retryOf && <><dt>返工自</dt><dd>{name(step.retryOf)}</dd></>}
      {step.supersededBy && <><dt>后续步骤</dt><dd>{name(step.supersededBy)}</dd></>}
      {step.reason && <><dt>等待或调整原因</dt><dd>{step.reason}</dd></>}
      {step.instruction && <><dt>工作说明</dt><dd>{step.instruction}</dd></>}
    </dl>
    {step.inputs.length > 0 && <details open><summary>输入与版本</summary><ul className="aiws-office-records">
      {step.inputs.map((input, index) => <li key={index}><strong>{input.name}</strong>
        {input.version && <span>版本 <code>{input.version}</code></span>}
        {input.state && <span>{statusLabel(input.state)}</span>}
      </li>)}
    </ul></details>}
    <details open><summary>运行记录 · {step.attempts.length}</summary>
      {step.attempts.length ? <ol className="aiws-office-records">
        {step.attempts.map(attempt => <Attempt key={attempt.id} attempt={attempt} openFile={openFile} />)}
      </ol> : <p>尚无运行记录。</p>}
    </details>
  </aside>
}

export function isArchived(step: FlowStep) {
  return step.historical || Boolean(step.supersededBy) ||
    ['withdrawn', 'removed', 'historical', 'superseded'].includes(step.state)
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
  return <div className="aiws-office-viewport">
    <div className="aiws-office-zoom" role="group" aria-label="流程图缩放">
      <button type="button" aria-label="缩小" disabled={scale <= MIN_ZOOM}
        onClick={() => setZoom(Math.max(MIN_ZOOM, scale - 0.25))}>−</button>
      <button type="button" aria-label="恢复原始大小" title="恢复至 100%" onClick={() => setZoom(1)}>
        {percent || '<1'}%
      </button>
      <button type="button" aria-label="放大" disabled={scale >= MAX_ZOOM}
        onClick={() => setZoom(Math.min(MAX_ZOOM, scale + 0.25))}>+</button>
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

export function TaskGraph({ task, openFile, initialStep }: { task: FlowTask; openFile: OpenFile; initialStep?: string }) {
  const marker = useId()
  const [selection, select] = useState(initialStep)
  const [expanded, setExpanded] = useState(() => task.steps.some(step => step.id === initialStep && isArchived(step)))
  const { current, archived, edges, points, width, height, overpasses } = useMemo(() => {
    const current = task.steps.filter(step => !isArchived(step))
    return { current, archived: task.steps.filter(isArchived), ...layout(current) }
  }, [task.steps])
  const selected = task.steps.find(step => step.id === selection)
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
  const detail = selected && <StepDetail key={selected.id} step={selected} task={task} priority={selected.id === priorityStep}
    openFile={openFile} onClose={() => select(undefined)} />
  return <>
    {current.length > 0 && <GraphViewport width={width} height={height}>
      <svg className="aiws-office-edges" width={width} height={height} aria-hidden="true">
        <defs><marker id={marker} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" orient="auto">
          <path d="M1 1 L7 4 L1 7" fill="none" stroke="context-stroke" />
        </marker></defs>
        {edges.map(edge => {
          const from = points.get(edge.from)!
          const to = points.get(edge.to)!
          const x1 = from.x + CARD_WIDTH
          const y1 = from.y + CARD_HEIGHT / 2
          const x2 = to.x - 4
          const y2 = to.y + CARD_HEIGHT / 2
          const mid = x1 + (x2 - x1) / 2
          const lane = overpasses.indexOf(edge)
          const channel = GUTTER + lane * 8
          const path = lane === -1 ? `M${x1} ${y1} C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`
            : `M${x1} ${y1} H${x1 + 12} V${channel} H${x2 - 12} V${y2} H${x2}`
          return <path key={`${edge.kind}/${edge.from}/${edge.to}`} data-kind={edge.kind}
            d={path} markerEnd={`url(#${marker})`} />
        })}
      </svg>
      {current.map(card)}
    </GraphViewport>}
    {edges.some(edge => edge.kind !== 'dependency') && <p className="aiws-office-muted">
      实线为完成依赖。{edges.some(edge => edge.kind === 'checkpoint') && '点线为检查点依赖。'}
      {edges.some(edge => edge.kind === 'revision') && '虚线为返工。'}
    </p>}
    {selected && !isArchived(selected) && detail}
    {archived.length > 0 && <section className="aiws-office-archive">
      <button type="button" aria-expanded={expanded} onClick={() => {
        setExpanded(!expanded)
        if (selected && isArchived(selected)) select(undefined)
      }}>已撤下的任务 · {archived.length}</button>
      {expanded && <>
        <div className="aiws-office-archive-cards">{archived.map(card)}</div>
        {selected && isArchived(selected) && detail}
      </>}
    </section>}
  </>
}
