// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ConnectionHandle, ConnectionState, ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalAgents } from '../../src/office-client/agents.tsx'
import type { FlowAttempt, FlowStep, FlowWorkVersion, OfficeAgent, TaskSnapshot } from '../../src/office-client/contract.ts'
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

  it('defaults to published work and traces a priority item to its run without opening a checkpoint candidate', async () => {
    const version: FlowWorkVersion = {
      id: 'work-v1', file: { id: 'artifact-v1', name: '缺价.xlsx', version: 'artifact-v1', path: '/isolated/缺价.xlsx' },
      covered: ['第一批在售记录'], evidence: ['在售视图 R02 · SKU B'], pending: ['第二批待查'], stepId: 'work',
    }
    const work: FlowStep = { ...step('work', '制作缺价清单'), state: 'running',
      requested: { adapter: 'dsh', modelProvider: 'local', model: 'planned', reasoningEffort: 'medium' },
      attempts: [{ id: 'attempt-work', runId: 'run-work', state: 'running', agent: 'DSH', files: [],
        requested: { adapter: 'dsh', modelProvider: 'local', model: 'requested-model', reasoningEffort: 'high' },
        actualConfig: { modelProvider: 'local', model: 'verified-model', reasoningEffort: 'medium', evidence: 'request header 7' },
        checkpoints: [{ id: 'checkpoint-1', summary: '第一批检查点', covered: ['首批'], evidence: ['在售 R02'], pending: ['附件未读'] }],
      }],
    }
    const slow: FlowStep = { ...step('slow', '读取其余附件'), state: 'accepted',
      attempts: [{ id: 'attempt-slow', state: 'accepted', runId: 'received-run', files: [] }],
    }
    const preview: FlowStep = { ...step('preview', '排版缺价清单'), checkpointDependencies: [work.id] }
    const office = snapshot('north', '北楼', [work, slow, preview])
    if (office.state !== 'bound') throw new Error('invalid fixture')
    office.task.phase = 'active'
    office.task.workResults = [{ key: 'prices', title: '缺价清单', priority: true, stepId: work.id, current: version },
      { key: 'full-report', title: '完整报告', pending: ['附件正文待查'] }]
    office.task.deliveries = [{ id: 'prepared-receipt', grade: 'formal', state: 'pending', files: [] }]
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockResolvedValueOnce(result(office)).mockResolvedValueOnce(result(true))
    await act(async () => { root.render(<TaskFlow connection={desktop(call).connection} sessionId="north" />) })
    const resultPanel = element.querySelector('.aiws-office-work-results')!
    expect(element.querySelector('[aria-pressed="true"]')?.textContent).toBe('工作成果')
    expect(element.querySelector('.aiws-office-graph')).toBeNull()
    expect(element.textContent).toContain('实际运行 1 次')
    expect(element.textContent).toContain('已受理待执行 1 次')
    expect(resultPanel.textContent).toContain('当前优先')
    expect(resultPanel.textContent).toContain('当前工作版本')
    expect(resultPanel.textContent).toContain('第一批在售记录')
    expect(resultPanel.textContent).toContain('在售视图 R02 · SKU B')
    expect(resultPanel.textContent).toContain('第二批待查')
    expect(resultPanel.textContent).toContain('附件正文待查')
    expect(element.textContent).toContain('正式版 · 待呈现')
    expect(element.textContent).not.toContain('已交付')
    expect(call).toHaveBeenCalledTimes(1)
    await click('打开文件 缺价.xlsx')
    expect(call.mock.calls[1]!.slice(0, 3)).toEqual(['/api', 'aiwsOffice/openFile', { args: { sessionId: 'north', id: 'artifact-v1' } }])
    await click('查看制作步骤')
    expect(document.activeElement?.textContent).toBe('流程图')
    expect(element.querySelector('.aiws-office-node')?.textContent).toContain('当前优先')
    expect(element.querySelectorAll('path[data-kind="checkpoint"]')).toHaveLength(1)
    const detail = element.querySelector('aside[aria-label="制作缺价清单详情"]')!
    expect(detail.textContent).toContain('run-work')
    expect(detail.textContent).toContain('请求配置 DSH 子代理 · local/requested-model · 推理强度 high')
    expect(detail.textContent).toContain('实际配置 local/verified-model · 推理强度 medium')
    expect(detail.textContent).toContain('request header 7')
    expect(detail.textContent).toContain('第一批检查点')
    expect(detail.textContent).toContain('附件未读')
    expect(detail.querySelector('[aria-label^="打开文件"]')).toBeNull()
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('shows a Codex reroute with the timestamp of its original configuration in the step details', async () => {
    const failure = 'Codex 报告本次运行发生模型改道（old-model → new-model）。'
    const failed: FlowStep = { ...step('rerouted', '生成文本'), state: 'failed', reason: failure,
      attempts: [{ id: 'attempt', state: 'failed', runId: 'original-run', files: [], reason: failure,
        actualConfig: { modelProvider: 'openai', model: 'old-model', reasoningEffort: 'low', evidence: 'receipt-1',
          verifiedAt: '2026-01-01T01:00:30Z', verificationStage: 'before_prompt' },
      }],
    }
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockResolvedValue(result(snapshot('north', '北楼', [failed])))
    await act(async () => { root.render(<TaskFlow connection={desktop(call).connection} sessionId="north" />) })
    await click('生成文本')
    const detail = element.querySelector('aside[aria-label="生成文本详情"]')!
    expect(detail.textContent).toContain('启动前确认的配置 openai/old-model · 推理强度 low')
    expect(detail.textContent).toContain(failure)
    expect(detail.querySelector('time[datetime="2026-01-01T01:00:30Z"]')).toBeTruthy()
  })

  it('separates the selected route and acceptance from execution while a Bridge run is unconfirmed', async () => {
    const requested: FlowAttempt['requested'] = { adapter: 'bridge', agentId: 'kimi', modelProvider: 'moonshot',
      model: 'planned-model', reasoningEffort: 'high' }
    const accepted: FlowAttempt = { id: 'attempt-kimi', state: 'accepted', runId: 't_kimi', agent: 'kimi', files: [],
      selectionReason: '真人点名：kimi', requested, actualConfig: { adapter: 'bridge', agentId: 'kimi' } }
    const view = (revision: number, state: string, attempt: FlowAttempt) => {
      const office = snapshot('north', '北楼', [{ ...step('draft', '写初稿'), requestedAgentId: 'kimi', state, attempts: [attempt] }], revision)
      if (office.state !== 'bound') throw new Error('invalid fixture')
      office.task.phase = 'active'
      return result(office)
    }
    const call = vi.fn<ConnectionHandle['rpc']['call']>()
      .mockResolvedValueOnce(view(1, 'accepted', accepted))
      .mockResolvedValueOnce(view(2, 'blocked', { ...accepted, state: 'unknown', reason: '原运行身份尚未对账' }))
    await act(async () => { root.render(<TaskFlow connection={desktop(call).connection} sessionId="north" />) })
    await click('写初稿')
    const card = () => element.querySelector('.aiws-office-node')?.textContent
    const detail = () => element.querySelector('aside[aria-label="写初稿详情"]')?.textContent
    expect(card()).toContain('受理入口 kimi')
    expect(card()).not.toContain('实际代理 kimi')
    expect(detail()).toContain('选派依据 真人点名：kimi')
    expect(detail()).toContain('请求配置 本地代理 · kimi · moonshot/planned-model · 推理强度 high')
    expect(detail()).toContain('入口编号 t_kimi')
    expect(detail()).toContain('实际配置待核实')
    expect(detail()).not.toContain('实际配置 本地代理')
    await click('刷新')
    expect(card()).toContain('受理入口 kimi')
    expect(card()).not.toContain('实际代理 kimi')
    expect(detail()).toContain('原运行身份尚未对账')
    expect(detail()).not.toContain('实际代理 kimi')
  })

  it('keeps a prior actual agent in the history while the retry awaits its own execution', async () => {
    const previous: FlowAttempt = { id: 'first-attempt', state: 'failed', runId: 't_first', agent: 'kimi',
      startedAt: '2026-12-03T07:00:00Z', files: [] }
    const claimed: FlowAttempt = { id: 'second-attempt', state: 'claimed', files: [], selectionReason: '匹配任务标签：写作',
      requested: { adapter: 'bridge', agentId: 'codex' } }
    const running: FlowAttempt = { ...claimed, state: 'running', runId: 't_second', agent: 'codex',
      actualConfig: { adapter: 'bridge', agentId: 'codex', modelProvider: 'openai', model: 'observed-model',
        reasoningEffort: 'medium', evidence: 'config-receipt' } }
    const view = (revision: number, state: string, attempts: FlowAttempt[]) => {
      const office = snapshot('north', '北楼', [{ ...step('retry', '重试写稿'), state, attempts }], revision)
      if (office.state !== 'bound') throw new Error('invalid fixture')
      office.task.phase = 'active'
      return result(office)
    }
    const call = vi.fn<ConnectionHandle['rpc']['call']>()
      .mockResolvedValueOnce(view(1, 'ready', [previous]))
      .mockResolvedValueOnce(view(2, 'claimed', [previous, claimed]))
      .mockResolvedValueOnce(view(3, 'running', [previous, running]))
    await act(async () => { root.render(<TaskFlow connection={desktop(call).connection} sessionId="north" />) })
    await click('重试写稿')
    const card = () => element.querySelector('.aiws-office-node')?.textContent
    const detail = () => element.querySelector('aside[aria-label="重试写稿详情"]')?.textContent
    expect(card()).not.toContain('kimi')
    expect(detail()).toContain('运行编号 t_first')
    expect(detail()).toContain('实际代理 kimi')
    await click('刷新')
    expect(card()).not.toContain('kimi')
    expect(card()).not.toContain('实际代理 codex')
    expect(detail()).toContain('选派依据 匹配任务标签：写作')
    await click('刷新')
    expect(card()).toContain('实际代理 codex')
    expect(card()).not.toContain('kimi')
    expect(detail()).toContain('实际代理 kimi')
    expect(detail()).toContain('运行编号 t_second')
    expect(detail()).toContain('实际配置 本地代理 · codex · openai/observed-model · 推理强度 medium')
  })

  it('keeps a clicked version pinned across refresh and opens a newer same-name file only when selected', async () => {
    const version = (id: string, row: string): FlowWorkVersion => ({ id: `work-${id}`,
      file: { id: `file-${id}`, name: '缺价.xlsx', version: `file-${id}`, path: `/isolated/${id}/缺价.xlsx` },
      covered: [row], evidence: [], pending: [],
    })
    const first = version('first', 'SKU B')
    const second = version('second', 'SKU B、F')
    const state = (revision: number, current: FlowWorkVersion, history: FlowWorkVersion[] = []) => {
      const office = snapshot('north', '北楼', [], revision)
      if (office.state !== 'bound') throw new Error('invalid fixture')
      office.task.workResults = [{ key: 'prices', title: '缺价清单', current, history }]
      return office
    }
    const opening = deferred<ConnectionRpcResult<unknown>>()
    const call = vi.fn<ConnectionHandle['rpc']['call']>().mockResolvedValueOnce(result(state(1, first)))
      .mockReturnValueOnce(opening.promise).mockResolvedValueOnce(result(state(2, second, [first]))).mockResolvedValueOnce(result(true))
    await act(async () => { root.render(<TaskFlow connection={desktop(call).connection} sessionId="north" />) })
    await click('打开文件 缺价.xlsx')
    await click('刷新')
    const select = element.querySelector('select')!
    expect(select.value).toBe(first.id)
    expect(call.mock.calls[1]![3]?.aborted).toBe(false)
    expect(element.querySelector('.aiws-office-coverage')?.textContent).toContain('SKU B')
    expect(element.querySelector('.aiws-office-coverage')?.textContent).not.toContain('SKU B、F')
    await act(async () => { opening.settle(result(true)) })
    await act(async () => {
      select.value = ''
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(element.querySelector('.aiws-office-coverage')?.textContent).toContain('SKU B、F')
    await click('打开文件 缺价.xlsx')
    expect(call.mock.calls.filter(([, method]) => method === 'aiwsOffice/openFile').map(([, , args]) => args)).toEqual([
      { args: { sessionId: 'north', id: 'file-first' } },
      { args: { sessionId: 'north', id: 'file-second' } },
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
      { id: 'attempt-new', state: 'unknown', runId: 'accepted-then-unconfirmed', acceptedAt: '2026-12-03T07:00:00Z', files: [] },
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
  async function editTags(value: string) {
    const input = element.querySelector('textarea')!
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    await act(async () => {
      setter!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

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

  it('saves and clears work tags after reading them back while preserving an unconfirmed edit', async () => {
    let agent: OfficeAgent = { id: 'acp-agent', name: 'ACP 代理', enabled: false, available: false, capabilities: [], workTags: ['策划'] }
    let accept = false
    const call = vi.fn<ConnectionHandle['rpc']['call']>(async (_channel, method, payload) => {
      if (method === 'aiwsOffice/listAgents') return result([structuredClone(agent)])
      const { args } = payload as { args: { id: string; tags: string[] } }
      if (accept) agent = { ...agent, workTags: args.tags.length ? args.tags : undefined }
      return result(true)
    })
    await act(async () => { root.render(<LocalAgents connection={desktop(call).connection} onStartWork={() => {}} />) })
    expect(element.textContent).toContain('工作标签 策划')
    await click('编辑 ACP 代理 的工作标签')
    expect(element.querySelector('textarea')?.value).toBe('策划')
    const draft = '  表格复核  \n英文、中文改写\n\n表格复核'
    await editTags(draft)
    await click('保存 ACP 代理 的工作标签')
    expect(element.querySelector('[role="alert"]')?.textContent).toContain('工作标签尚未确认')
    expect(element.querySelector('textarea')?.value).toBe(draft)
    expect(element.textContent).toContain('工作标签 策划')

    accept = true
    await click('保存 ACP 代理 的工作标签')
    expect(element.querySelector('textarea')).toBeNull()
    expect(element.textContent).toContain('工作标签 表格复核、英文、中文改写')
    expect(element.textContent).toContain('已保存 ACP 代理 的工作标签。')
    await click('编辑 ACP 代理 的工作标签')
    await editTags('')
    await click('保存 ACP 代理 的工作标签')
    expect(element.textContent).toContain('工作标签 未设置')
    expect(call.mock.calls.filter(([, method]) => method === 'aiwsOffice/setAgentTags').map(([, , payload]) => payload)).toEqual([
      { args: { id: 'acp-agent', tags: ['表格复核', '英文、中文改写'] } },
      { args: { id: 'acp-agent', tags: ['表格复核', '英文、中文改写'] } },
      { args: { id: 'acp-agent', tags: [] } },
    ])
  })

  it('ignores a late tag readback from an interrupted desktop connection', async () => {
    const agent: OfficeAgent = { id: 'acp-agent', name: 'ACP 代理', enabled: true, available: true, capabilities: [], workTags: ['策划'] }
    const lateReadback = deferred<ConnectionRpcResult<unknown>>()
    const call = vi.fn<ConnectionHandle['rpc']['call']>()
      .mockResolvedValueOnce(result([agent]))
      .mockResolvedValueOnce(result(true))
      .mockReturnValueOnce(lateReadback.promise)
      .mockResolvedValueOnce(result([{ ...agent, workTags: ['复核'] }]))
    const { connection, setState } = desktop(call)
    await act(async () => { root.render(<LocalAgents connection={connection} onStartWork={() => {}} />) })
    await click('编辑 ACP 代理 的工作标签')
    const draft = 'LongTag'.repeat(40)
    await editTags(draft)
    await click('保存 ACP 代理 的工作标签')
    expect(call).toHaveBeenNthCalledWith(2, '/api', 'aiwsOffice/setAgentTags', { args: { id: agent.id, tags: [draft] } }, expect.anything())
    await act(async () => { setState('disconnected') })
    await act(async () => { setState('connected') })
    await act(async () => { lateReadback.settle(result([{ ...agent, workTags: [draft] }])) })
    expect(element.textContent).toContain('工作标签 复核')
    expect(element.textContent).not.toContain('已保存 ACP 代理 的工作标签。')
    expect(element.querySelector('textarea')?.value).toBe(draft)
  })
})
