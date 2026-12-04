import { useEffect, useRef, useState } from 'react'
import type { FlowEvidence, FlowFile, FlowMaterial } from './contract.ts'

export type OpenFile = (id: string, signal: AbortSignal) => Promise<boolean>

const statuses: Record<string, string> = {
  'awaiting-authorization': '等待授权', active: '执行已授权', paused: '已暂停', stopped: '已停止',
  'awaiting-plan': '等待制定计划', 'waiting-material': '等待材料', waiting: '等待前置步骤',
  'waiting-dependency': '等待前置步骤', 'waiting-authorization': '等待授权', 'waiting-agent': '等待代理',
  queued: '等待启动', pending: '待处理', planned: '已计划', ready: '可启动', blocked: '待处理阻塞',
  'start-unknown': '启动状态未确认', 'launch-unconfirmed': '启动状态未确认', 'start-unconfirmed': '启动状态未确认',
  claimed: '已认领，待提交', starting: '正在启动', submitting: '等待入口受理', accepted: '已受理', running: '执行中', reconciling: '正在对账',
  'not-started': '确认尚未启动', conflicting: '运行证据待核实',
  unknown: '状态待核实', failed: '失败', rejected: '已拒绝', canceled: '已取消', cancelled: '已取消', interrupted: '已中断',
  done: '已完成', completed: '已完成', succeeded: '已完成', success: '已完成', 'draft-delivered': '初稿已交付',
  superseded: '已替代', historical: '历史步骤', removed: '已撤下', withdrawn: '已撤下', skipped: '已跳过',
  received: '已接收', available: '可用', mentioned: '已登记引用', missing: '缺少材料', invalid: '材料不可用', unavailable: '材料不可用',
  prepared: '待呈现', presenting: '正在呈现', delivered: '已交付', presented: '已交付', verified: '已核验',
  passed: '通过', pass: '通过', 'needs-changes': '需修改', revise: '需修改', 'missing-material': '缺材料',
}
const roles: Record<string, string> = { prepare: '准备', produce: '制作', check: '确定性检查', review: '独立复核', revise: '修订', revision: '修订' }
const sources: Record<string, string> = { attachment: '对话附件', path: '本地文件', 'local-path': '本地文件', project: '项目资料', 'project-file': '项目资料' }
const capabilities: Record<string, string> = { prepare: '准备', produce: '制作', review: '独立复核', revise: '修订',
  file: '文件处理', code: '编程', text: '文本处理', spreadsheet: '表格处理' }

export const statusLabel = (state: string) => statuses[state] ?? state
export const roleLabel = (role: string) => roles[role] ?? role
export const capabilityLabel = (capability: string) => capabilities[capability] ?? capability
export const protocolLabel = (protocol: string) => ({ acp: 'ACP', cli: '官方 CLI', dsh: 'DSH', 'native-cli': '官方 CLI' }[protocol.toLowerCase()] ?? protocol)

export function formatTime(timestamp: string): string {
  const date = new Date(timestamp)
  return Number.isFinite(date.valueOf()) ? date.toLocaleString() : timestamp
}

function OpenFileButton({ file, openFile }: { file: FlowFile; openFile: OpenFile }) {
  const operation = useRef<AbortController>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  useEffect(() => () => { operation.current?.abort() }, [])
  async function open() {
    if (operation.current) return
    const request = new AbortController()
    operation.current = request
    setBusy(true)
    setError(undefined)
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12_000)])
      if (!await openFile(file.id, signal)) throw new Error('无法在本机打开此文件。')
      signal.throwIfAborted()
    } catch (failure) {
      if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : '无法在本机打开此文件。')
    } finally {
      if (!request.signal.aborted) setBusy(false)
      operation.current = undefined
    }
  }
  return <div>
    <button type="button" className="aiws-office-button" disabled={busy} aria-label={`打开文件 ${file.name}`}
      onClick={() => { void open() }}>{busy ? '正在打开…' : '打开文件'}</button>
    {error && <p role="alert">{error}</p>}
  </div>
}

export function FileList({ files, openFile }: { files: FlowFile[]; openFile: OpenFile }) {
  return <ul className="aiws-office-records">{files.map(file => <li key={file.id}>
    <strong>{file.name}</strong>
    {file.version && <span>版本 <code>{file.version}</code></span>}
    {file.sha256 && <span>SHA-256 <code>{file.sha256}</code></span>}
    {file.path && <><span>位置 <code>{file.path}</code></span><OpenFileButton file={file} openFile={openFile} /></>}
  </li>)}</ul>
}

export function CoverageDetails({ covered, evidence, pending }: FlowEvidence) {
  const facts = [
    { label: '覆盖范围', values: covered },
    { label: '来源证据', values: evidence },
    { label: '待核', values: pending },
  ].filter(fact => fact.values.length > 0)
  if (!facts.length) return null
  return <dl className="aiws-office-facts aiws-office-coverage">
    {facts.map(({ label, values }) => <div key={label}>
      <dt>{label}</dt><dd><ul>{values.map((value, index) => <li key={index}>{value}</li>)}</ul></dd>
    </div>)}
  </dl>
}

export function MaterialList({ materials }: { materials: FlowMaterial[] }) {
  return <ul className="aiws-office-records">{materials.map((material, index) => <li key={`${material.id}/${index}`}>
    <strong>{material.name}</strong>
    <span>{sources[material.source] ?? material.source} · {statusLabel(material.state)}{material.superseded && ' · 历史版本'}</span>
    {material.version && <span>版本 <code>{material.version}</code></span>}
    {material.reference && <span>来源 <code>{material.reference}</code></span>}
    {material.reason && <span>{material.reason}</span>}
  </li>)}</ul>
}
