// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ConnectionHandle, ConnectionState, ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalAgents } from '../../src/office-client/agents.tsx'
import type { FlowStep, OfficeAgent, TaskSnapshot } from '../../src/office-client/contract.ts'
import { OfficePlanCard } from '../../src/office-client/plan-card.tsx'
import type { OfficeConnection } from '../../src/office-client/rpc.ts'
import { TaskFlow } from '../../src/office-client/task-flow.tsx'

const result = (value: unknown): ConnectionRpcResult<unknown> => ({ ok: true, value })

function desktop(call: ConnectionHandle['rpc']['call'], isLoopback = true) {
  let state: ConnectionState = 'connected'
  const listeners = new Set<() => void>()
  const connection: OfficeConnection = {
    state: {
      subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
      getSnapshot: () => state,
    },
    generation: { subscribe: () => () => {}, getSnapshot: () => undefined },
    rpc: { call },
    isLoopback,
  }
  return { connection, setState(next: ConnectionState) { state = next; listeners.forEach(listener => listener()) } }
}

const step = (id: string, title: string, dependencies: string[] = []): FlowStep => ({
  id, title, role: 'prepare', state: 'waiting', plannedAgent: 'DSH', dependencies, inputs: [], attempts: [],
})
const snapshot = (sessionId: string, id: string, steps: FlowStep[] = [], revision = 1): TaskSnapshot => ({
  sessionId, state: 'bound', task: {
    id, title: `${id} 试单`, projectId: `${id}-project`, revision, phase: 'awaiting-authorization',
    planRevision: 2, planHistory: [], materials: [], steps, deliveries: [],
  },
})

let element: HTMLDivElement
let root: Root
const actGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
beforeEach(() => {
  actGlobal.IS_REACT_ACT_ENVIRONMENT = true
  element = document.createElement('div')
  document.body.append(element)
  root = createRoot(element)
})
afterEach(async () => {
  await act(async () => { root.unmount() })
  element.remove()
  delete actGlobal.IS_REACT_ACT_ENVIRONMENT
})

async function click(text: string) {
  const button = [...element.querySelectorAll('button')].find(node => node.textContent?.includes(text) || node.getAttribute('aria-label') === text)
  expect(button, text).toBeDefined()
  await act(async () => { button!.click() })
}

function deferred<T>() {
  let settle!: (value: T) => void
  const promise = new Promise<T>(resolve => { settle = resolve })
  return { promise, settle }
}

describe('desktop task graph', () => {
  it('renders only the saved work_plan result for its own completed turn without expanding a tool row', async () => {
    const source = {
      getSnapshot: () => [{ root: {
        kind: 'tool-result', name: 'work_plan', isError: false,
        content: [{ type: 'text', text: '计划 v2 · 汇总本周进展\n1. 整理材料\n状态 · 已展示计划，等待你的明确放行。' }],
      } }] as never,
      subscribe: () => () => {},
    }
    const props = {
      turn: { turn: 7 }, seq: 7, openFile: () => {},
      useWorkPlans: () => source.getSnapshot(),
    } as unknown as Parameters<typeof OfficePlanCard>[0]
    await act(async () => { root.render(<OfficePlanCard {...props} />) })
    expect(element.querySelector('[data-aiws-work-plan]')?.textContent).toContain('计划 v2 · 汇总本周进展')
    expect(element.querySelector('[data-aiws-work-plan]')?.textContent).toContain('整理材料')

    const otherTurn = {
      ...props,
      useWorkPlans: () => ([{ root: {
        kind: 'tool-result', name: 'work_status', isError: false,
        content: [{ type: 'text', text: '不应显示' }],
      } }] as never),
    }
    await act(async () => { root.render(<OfficePlanCard {...otherTurn} />) })
    expect(element.querySelector('[data-aiws-work-plan]')).toBeNull()

    const activePlan = {
      ...props,
      useWorkPlans: () => ([{ root: {
        kind: 'tool-result', name: 'work_plan', isError: false,
        content: [{ type: 'text', text: JSON.stringify({ status: 'opened', graph: { phase: 'active' } }) }],
      } }] as never),
    }
    await act(async () => { root.render(<OfficePlanCard {...activePlan} />) })
    expect(element.querySelector('[data-aiws-work-plan]')).toBeNull()
  })

  it('renders parallel preparation and join, and uses only a snapshot read for view, detail, and refresh', async () => {
    const prepare = step('prepare', '提取纪要')
    const table = step('table', '提取旧表')
    const create = step('create', '制作 XLSX', ['prepare', 'table'])
    const call = vi.fn<ConnectionHandle['rpc']['call']>(async () => result(snapshot('north', '北楼', [prepare, table, create])))
    const { connection } = desktop(call)
    await act(async () => { root.render(<TaskFlow connection={connection} sessionId="north" />) })
    expect(element.textContent).toContain('实际运行 0 次')
    expect(element.textContent).toContain('等待授权')
    const cards = [...element.querySelectorAll<HTMLButtonElement>('.aiws-office-node')]
    expect(cards[0]!.style.left).toBe(cards[1]!.style.left)
    expect(cards[2]!.style.left).not.toBe(cards[1]!.style.left)
    expect(element.querySelectorAll('path[data-kind="dependency"]')).toHaveLength(2)
    await click('制作 XLSX')
    expect(element.querySelector('aside')?.textContent).toContain('提取纪要、提取旧表')
    expect(element.querySelector('aside')?.textContent).toContain('尚无运行记录')
    expect(call).toHaveBeenCalledTimes(1)
    await click('刷新')
    expect(call.mock.calls.map(([channel, method, args]) => [channel, method, args])).toEqual([
      ['/api', 'aiwsOffice/snapshot', { args: { sessionId: 'north' } }],
      ['/api', 'aiwsOffice/snapshot', { args: { sessionId: 'north', fresh: true } }],
    ])
  })

  it('clears the old graph immediately and ignores late, foreign, and older revision snapshots', async () => {
    const old = deferred<ConnectionRpcResult<unknown>>()
    const south = deferred<ConnectionRpcResult<unknown>>()
    const call = vi.fn<ConnectionHandle['rpc']['call']>()
      .mockResolvedValueOnce(result(snapshot('north', '北楼')))
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(south.promise)
      .mockResolvedValueOnce(result(snapshot('north', '北楼串线')))
      .mockResolvedValueOnce(result(snapshot('south', '南楼', [], 1)))
    const { connection } = desktop(call)
    await act(async () => { root.render(<TaskFlow connection={connection} sessionId="north" />) })
    expect(element.textContent).toContain('北楼 试单')
    await click('刷新')
    await act(async () => { root.render(<TaskFlow connection={connection} sessionId="south" />) })
    expect(call.mock.calls[1]![3]?.aborted).toBe(true)
    expect(element.textContent).not.toContain('北楼')
    await act(async () => {
      south.settle(result(snapshot('south', '南楼', [step('summarize', '薄荷雨伞')], 4)))
      old.settle(result(snapshot('north', '北楼延迟')))
    })
    await click('刷新')
    expect(element.textContent).toContain('任务暂时无法同步')
    expect(element.textContent).not.toContain('北楼')
    await click('刷新')
    expect(element.textContent).toContain('薄荷雨伞')
  })

  it('retains same-session state while disconnected, resumes reading, and opens a registered delivery through the host only on click', async () => {
    const north = snapshot('north', '北楼')
    if (north.state !== 'bound') throw new Error('invalid fixture')
    north.task.deliveries = [{ id: 'receipt', grade: 'formal', state: 'presented', files: [
      { id: 'file-v2', name: '行动清单.xlsx', version: 'v2', path: '/isolated/行动清单.xlsx' },
    ] }]
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockResolvedValueOnce(result(north))
      .mockResolvedValueOnce(result(north)).mockResolvedValueOnce(result(true))
    const host = desktop(call)
    await act(async () => { root.render(<TaskFlow connection={host.connection} sessionId="north" />) })
    await act(async () => { host.setState('disconnected') })
    expect(element.textContent).toContain('最近同步')
    expect(element.textContent).toContain('上次同步的记录')
    expect(element.textContent).toContain('行动清单.xlsx')
    expect(call).toHaveBeenCalledTimes(1)
    await act(async () => { host.setState('connected') })
    await click('打开文件 行动清单.xlsx')
    expect(call.mock.calls.map(([, method]) => method)).toEqual(['aiwsOffice/snapshot', 'aiwsOffice/snapshot', 'aiwsOffice/openFile'])
    expect(call.mock.calls[2]![2]).toEqual({ args: { sessionId: 'north', id: 'file-v2' } })
  })

  it('folds withdrawn steps out of the graph while retaining current revision paths', async () => {
    const original = { ...step('first-draft', '旧草稿'), historical: true, supersededBy: 'revision', state: 'historical', attempts: [
      { id: 'attempt-1', state: 'succeeded', agent: '已移除的代理', runId: 'run-first', protocol: 'cli', files: [] },
    ] }
    const review = { ...step('review', '首次复核', ['first-draft']), role: 'review', state: 'completed', attempts: [
      { id: 'attempt-2', state: 'succeeded', agent: 'DSH', runId: 'run-review', files: [],
        review: { verdict: 'revise', version: 'draft-v1', issues: [{ item: 'C3 日期缺依据', evidence: '纪要 M02', action: '清空日期' }] } },
    ] }
    const revision = { ...step('revision', '修订日期', ['review']), role: 'revise', retryOf: 'review' }
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockResolvedValue(result(snapshot('north', '北楼', [original, review, revision])))
    await act(async () => { root.render(<TaskFlow connection={desktop(call).connection} sessionId="north" />) })
    expect(element.querySelector('path[data-kind="revision"]')).toBeTruthy()
    expect(element.querySelectorAll('path[data-kind]')).toHaveLength(1)
    expect(element.querySelectorAll('.aiws-office-graph .aiws-office-node')).toHaveLength(2)
    expect(element.textContent).not.toContain('旧草稿')
    await click('首次复核')
    const details = element.querySelector('aside')!
    expect(details.textContent).toContain('run-review')
    expect(details.textContent).toContain('受检版本 draft-v1')
    expect(details.textContent).toContain('纪要 M02')
    await click('已撤下的任务')
    expect(element.textContent).toContain('旧草稿')
    expect(element.querySelectorAll('path[data-kind]')).toHaveLength(1)
    expect(element.querySelector('.aiws-office-graph')?.textContent).not.toContain('旧草稿')
    await click('旧草稿')
    expect(element.querySelector('aside')?.textContent).toContain('run-first')
    expect(element.querySelector('aside')?.textContent).toContain('已移除的代理 · 官方 CLI')
    await click('已撤下的任务')
    expect(element.textContent).not.toContain('旧草稿')
    expect(call).toHaveBeenCalledTimes(1)
  })

  it('keeps zoom level across refresh and offers a viewport fit', async () => {
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockResolvedValue(result(snapshot('north', '北楼', [
      step('prepare', '整理材料'), step('write', '写作', ['prepare']), step('review', '复核', ['write']),
    ])))
    await act(async () => { root.render(<TaskFlow connection={desktop(call).connection} sessionId="north" />) })
    const viewport = element.querySelector<HTMLElement>('.aiws-office-graph-scroll')!
    const scale = () => element.querySelector<HTMLElement>('.aiws-office-graph')!.style.transform
    expect(scale()).toBe('scale(1)')
    await click('放大')
    expect(scale()).toBe('scale(1.25)')
    await click('刷新')
    expect(element.textContent).toContain('125%')
    await click('缩小')
    expect(element.textContent).toContain('100%')
    await click('放大')
    await click('恢复原始大小')
    expect(element.textContent).toContain('100%')
    await click('适应窗口')
    expect(element.querySelector('[aria-pressed="true"]')?.textContent).toBe('适应窗口')
    Object.defineProperty(viewport, 'offsetHeight', { value: 200 })
    const handle = element.querySelector('[role="separator"]')!
    await act(async () => { handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    expect(viewport.style.height).toBe('232px')
    await click('刷新')
    expect(viewport.style.height).toBe('232px')
  })

  it('orders plan changes as a newest-first timeline even when received out of order', async () => {
    const office = snapshot('north', '北楼', [{ ...step('first', '初稿'), state: 'withdrawn' }, step('second', '修订')])
    if (office.state !== 'bound') throw new Error('invalid fixture')
    office.task.planRevision = 5
    office.task.planReason = undefined
    office.task.planHistory = [
      { revision: 1, reason: '最早计划', stepIds: ['first'] },
      { revision: 4, reason: '最近调整', stepIds: ['second'] },
      { revision: 2, reason: '中间调整', stepIds: ['first', 'second'] },
    ]
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockResolvedValue(result(office))
    await act(async () => { root.render(<TaskFlow connection={desktop(call).connection} sessionId="north" />) })
    const timeline = element.querySelector('.aiws-office-plan-timeline')!
    expect([...timeline.querySelectorAll('strong')].map(node => node.textContent))
      .toEqual(['当前计划 v5', '计划 v4', '计划 v2', '计划 v1'])
    expect(timeline.firstElementChild?.textContent).toBe('当前计划 v5修订')
    expect(timeline.textContent).toContain('最近调整')
    expect(timeline.textContent).toContain('最早计划')
    expect(element.querySelector('.aiws-office-graph')?.textContent).not.toContain('初稿')
  })

  it('labels previous receipts as historical and counts only confirmed runs when a revision start is unresolved', async () => {
    const previous = { ...step('first-draft', '旧草稿'), historical: true, state: 'historical', attempts: [
      { id: 'attempt-old', state: 'succeeded', runId: 'confirmed-run', files: [] },
    ] }
    const revision = { ...step('revision', '修订'), role: 'revise', state: 'blocked', attempts: [
      { id: 'attempt-new', state: 'unknown', files: [] },
    ] }
    const office = snapshot('north', '北楼', [previous, revision])
    if (office.state !== 'bound') throw new Error('invalid fixture')
    office.task.phase = 'active'
    office.task.deliveries = [{ id: 'receipt-old', grade: 'draft', state: 'presented', files: [{ id: 'old', name: '初稿.xlsx' }] }]
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockResolvedValue(result(office))
    await act(async () => { root.render(<TaskFlow connection={desktop(call).connection} sessionId="north" />) })
    const taskFacts = element.querySelector('[aria-label="任务状态"]')?.textContent
    expect(taskFacts).toContain('执行已授权')
    expect(taskFacts).toContain('已确认运行 1 次')
    expect(taskFacts).toContain('有启动状态待核实')
    expect(taskFacts).not.toContain('已交付')
    expect(element.querySelector('[aria-label="最近一条历史回执"]')?.textContent).toContain('历史回执 · 初稿 · 已交付 · 初稿.xlsx')
  })
})

describe('local agents settings', () => {
  it('reads eligibility, checks each chosen connection, and uses server readback to add and remove agents', async () => {
    const agents: OfficeAgent[] = [
      { id: 'acp-agent', name: 'ACP 代理', enabled: false, available: true, preferredProtocol: 'acp', capabilities: ['review'] },
      { id: 'cli-agent', name: '命令行代理', enabled: true, available: true, protocol: 'cli', capabilities: ['text'] },
    ]
    const call = vi.fn<ConnectionHandle['rpc']['call']>(async (_channel, method, payload) => {
      const { args } = payload as { args: { id?: string; enabled?: boolean } }
      if (method === 'aiwsOffice/listAgents') return result(structuredClone(agents))
      const selected = agents.find(agent => agent.id === args.id)!
      if (method === 'aiwsOffice/setAgent') selected.enabled = args.enabled!
      if (method === 'aiwsOffice/probeAgent') selected.check = { state: 'connected', at: '2026-12-01T23:00:00Z', protocol: 'acp' }
      return result(true)
    })
    const start = vi.fn()
    await act(async () => { root.render(<LocalAgents connection={desktop(call).connection} onStartWork={start} />) })
    expect(element.textContent).toContain('优先协议 ACP')
    expect(element.textContent).toContain('使用协议 官方 CLI')
    expect(element.textContent).toContain('适用工作 独立复核')
    expect(call).toHaveBeenCalledTimes(1)
    await click('添加 ACP 代理')
    await click('检查 ACP 代理 的连接')
    expect(element.textContent).toContain('使用协议 ACP')
    expect(element.textContent).toContain('连接可用')
    await click('移除 ACP 代理')
    expect(element.textContent).toContain('已移除 ACP 代理')
    await click('打开工作主控')
    expect(start).toHaveBeenCalledOnce()
    expect(call.mock.calls.map(([, method, payload]) => [method, payload])).toEqual([
      ['aiwsOffice/listAgents', { args: {} }],
      ['aiwsOffice/setAgent', { args: { id: 'acp-agent', enabled: true } }],
      ['aiwsOffice/listAgents', { args: {} }],
      ['aiwsOffice/probeAgent', { args: { id: 'acp-agent' } }],
      ['aiwsOffice/listAgents', { args: {} }],
      ['aiwsOffice/setAgent', { args: { id: 'acp-agent', enabled: false } }],
      ['aiwsOffice/listAgents', { args: {} }],
    ])
  })
})
