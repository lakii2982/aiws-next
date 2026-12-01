import { useId, useMemo, useState } from 'react'
import type { PanelSnapshot } from '../workmode/panel.ts'

const CARD = { width: 184, height: 98, gapX: 28, gapY: 46, margin: 16 }

/** Group parallel steps by the longest active dependency path. Replaced edges are history. */
function layout({ nodes, edges }: PanelSnapshot) {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const successors = new Map(nodes.map(node => [node.id, [] as string[]]))
  const pending = new Map(nodes.map(node => [node.id, 0]))
  for (const edge of edges) {
    if (edge.kind === 'superseded') continue
    successors.get(edge.from)!.push(edge.to)
    pending.set(edge.to, pending.get(edge.to)! + 1)
  }
  const rows: string[][] = []
  let next = nodes.filter(node => !pending.get(node.id)).map(node => node.id)
  while (next.length) {
    const row = next
    rows.push(row)
    next = []
    for (const id of row) {
      for (const to of successors.get(id)!) {
        const left = pending.get(to)! - 1
        pending.set(to, left)
        if (!left) next.push(to)
      }
    }
  }
  const columns = rows.reduce((max, row) => Math.max(max, row.length), 1)
  const width = CARD.margin * 2 + columns * (CARD.width + CARD.gapX) - CARD.gapX
  const points = new Map<string, { x: number; y: number }>()
  rows.forEach((row, i) => {
    const start = CARD.margin + (columns - row.length) * (CARD.width + CARD.gapX) / 2
    row.forEach((id, j) => points.set(id, {
      x: start + j * (CARD.width + CARD.gapX), y: CARD.margin + i * (CARD.height + CARD.gapY),
    }))
  })
  return { ordered: rows.flat().map(id => byId.get(id)!), points, width,
    height: CARD.margin * 2 + rows.length * (CARD.height + CARD.gapY) - CARD.gapY }
}

export function WorkFlowGraph({ snapshot }: { snapshot: PanelSnapshot }) {
  const [chosen, choose] = useState<string>()
  const arrow = useId().replace(/:/g, '')
  const { ordered, points, width, height } = useMemo(() => layout(snapshot), [snapshot])
  const selected = ordered.find(node => node.id === chosen)
    ?? ordered.find(node => node.status === 'running')
    ?? ordered.find(node => node.status === 'queued' && node.label === '待开始')
    ?? ordered[0]
  if (!selected) return null
  const names = new Map(snapshot.nodes.map(node => [node.id, node.title]))
  const inputs = snapshot.edges.filter(edge => edge.to === selected.id && edge.kind !== 'superseded')
    .map(edge => [names.get(edge.from), edge.label].filter(Boolean).join(' · ')).join('、')
  const facts = [
    ['状态', selected.label || selected.status], ['步骤说明', selected.description], ['前置步骤', inputs], ['执行来源', selected.source],
    ['计划执行者', selected.plannedAgent || selected.agent], ['实际执行者', selected.actualAgent],
    ['协议', selected.protocol], ['运行编号', selected.runId], ['更新时间', selected.updatedAt],
    ['核对记录', selected.evidence], ['产物', selected.artifacts?.length ? undefined : selected.output],
  ]
  return <>
    <div className="awf-scroll" role="region" aria-label="任务依赖图" tabIndex={0}>
      <div className="awf-board" style={{ width, height }}>
        <svg width={width} height={height} aria-hidden="true">
          <defs><marker id={arrow} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M0 0 L8 4 L0 8 Z" fill="context-stroke" />
          </marker></defs>
          {snapshot.edges.map((edge, i) => {
            const a = points.get(edge.from)!, b = points.get(edge.to)!
            const sx = a.x + CARD.width / 2, sy = a.y + CARD.height
            const ex = b.x + CARD.width / 2, ey = b.y - 1, mid = (sy + ey) / 2
            // Route long/replaced dependencies beside the cards in the intervening ranks.
            const side = Math.min(a.x, b.x) - CARD.margin + 3 + (i % 3) * 3
            const d = b.y - a.y > (CARD.height + CARD.gapY) || ey < sy
              ? `M ${a.x} ${a.y + CARD.height / 2} H ${side} V ${b.y + CARD.height / 2} H ${b.x - 1}`
              : `M ${sx} ${sy} C ${sx} ${mid}, ${ex} ${mid}, ${ex} ${ey}`
            return <path key={i} className="awf-edge" data-kind={edge.kind} d={d} markerEnd={`url(#${arrow})`} />
          })}
        </svg>
        {ordered.map(node => {
          const point = points.get(node.id)!
          return <button key={node.id} type="button" className="awf-node" aria-pressed={node.id === selected.id}
            data-state={node.status} onClick={() => choose(node.id)}
            style={{ left: point.x, top: point.y, width: CARD.width, height: CARD.height }}>
            <span className="awf-state">{node.label || node.status}</span>
            <strong title={node.title}>{node.title}</strong>
            <small title={node.plannedAgent || node.agent}>计划：{node.plannedAgent || node.agent}</small>
            {node.actualAgent && <small title={node.actualAgent}>实际：{node.actualAgent}</small>}
          </button>
        })}
      </div>
    </div>
    <section className="awf-details" aria-label="节点详情"><h3>{selected.title}</h3><dl>
      {facts.filter(([, value]) => value).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl>
      {selected.artifacts?.length ? <details><summary>产物版本</summary><ul className="awf-detail-list">
        {selected.artifacts.map(file => <li key={file.ref + ':' + file.sha256}>{file.name} · <code>{file.sha256}</code></li>)}
      </ul></details> : null}
      {selected.history?.length ? <details><summary>历史运行</summary><ul className="awf-detail-list">
        {selected.history.map((run, index) => <li key={index}>{run}</li>)}
      </ul></details> : null}
    </section>
  </>
}
