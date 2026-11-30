import { describe, expect, it } from 'vitest'
import type { CardModel, CardState, ProjectorInput } from '../../src/experience/contracts.ts'
import { CardProjector } from '../../src/experience/projector.ts'
import type { ContractRecord, MissionRecord, NodeRecord } from '../../src/mission/contracts.ts'

const projector = new CardProjector()
const UPDATED_AT = '2026-11-30T14:05:00+08:00'

function contract(ignitionMode: 'auto' | 'explicit', version = 1): ContractRecord {
  return { version, blueprint: ['只读预检', '独立 worktree', '本地检查'], assumptions: [], ignitionMode, approved: true }
}

function mission(overrides: Partial<MissionRecord> = {}): MissionRecord {
  return {
    missionId: 'mi_1', shortCode: 'M-04', title: '接入体验层', goal: '让卡片说真话', status: 'open', phase: 'planned',
    graphRevision: 7, revision: 2, budget: { attempts: 5, wallClockH: 4 }, grantId: 'grant_1',
    createdAt: '2026-11-30T08:00:00+08:00', updatedAt: UPDATED_AT, ...overrides,
  }
}

function node(nodeId: string, overrides: Partial<NodeRecord> = {}): NodeRecord {
  return {
    nodeId, title: `任务 ${nodeId}`, goal: '', scopePaths: [], acceptance: [], missionId: 'mi_1', edges: [], kind: 'task',
    phase: 'running', priority: 0, attempts: [], graphRevision: 1, ...overrides,
  }
}

type Event = ProjectorInput['recentEvents'][number]
const event = (type: string, humanSummary?: string, ts = UPDATED_AT): Event => ({ type, ts, ...(humanSummary ? { humanSummary } : {}) })

function input(options: {
  mission?: MissionRecord
  nodes?: NodeRecord[]
  events?: Event[]
  pools?: ProjectorInput['pools']
  updatedAt?: string
} = {}): ProjectorInput {
  return {
    mission: options.mission ?? mission(),
    nodes: options.nodes ?? [],
    recentEvents: options.events ?? [],
    pools: options.pools ?? [],
    updatedAt: options.updatedAt ?? UPDATED_AT,
  }
}

const project = (options: Parameters<typeof input>[0] = {}): CardModel => projector.project(input(options))
const stateOf = (options: Parameters<typeof input>[0] = {}): CardState => project(options).state

function elementsOf(card: CardModel): Array<Record<string, unknown>> {
  return (projector.toFeishuCard(card).body as { elements: Array<Record<string, unknown>> }).elements
}

function sizeOf(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

describe('eight-state derivation', () => {
  it('starts in PREPARING without a contract and offers only 取消', () => {
    const card = project()
    expect(card).toMatchObject({ state: 'PREPARING', color: 'wathet', done: 0, total: 0 })
    expect(card.buttons.map(item => [item.label, item.action])).toEqual([['取消', 'mission.cancel']])
  })

  it('treats an explicit contract as IGNITING until ignition, and an auto contract as RUNNING', () => {
    expect(stateOf({ mission: mission({ contract: contract('explicit') }) })).toBe('IGNITING')
    expect(stateOf({ mission: mission({ contract: contract('explicit') }), events: [event('ignited')] })).toBe('RUNNING')
    expect(stateOf({ mission: mission({ contract: contract('auto') }) })).toBe('RUNNING')
  })

  it('accepts the mission graph as proof of ignition when the ignited event left the recent window', () => {
    expect(stateOf({ mission: mission({ contract: contract('explicit'), phase: 'running' }) })).toBe('RUNNING')
    expect(stateOf({ mission: mission({ contract: contract('explicit'), phase: 'review' }) })).toBe('RUNNING')
    expect(stateOf({ mission: mission({ contract: contract('explicit'), phase: 'planned' }) })).toBe('IGNITING')
    expect(stateOf({ mission: mission({ contract: contract('explicit'), phase: 'blocked' }) })).toBe('RUNNING')
    // The reversible path auto-ignites before the contract card is persisted; the graph already proves RUNNING.
    expect(stateOf({ mission: mission({ phase: 'running' }) })).toBe('RUNNING')
    expect(stateOf({ mission: mission({ phase: 'completed' }) })).toBe('RUNNING')
  })

  it('shows PRECHECK_FAILED from the event only while the mission is still preparing', () => {
    expect(stateOf({ events: [event('precheck_failed', '缺少工作区写权限')] })).toBe('PRECHECK_FAILED')
    // 005 §3: precheck_failed is a PREPARING transition; a late failure never replaces a contracted/running card.
    expect(stateOf({ mission: mission({ contract: contract('auto') }), events: [event('precheck_failed', '池不可用')] }))
      .toBe('RUNNING')
    expect(stateOf({ mission: mission({ contract: contract('explicit') }), events: [event('precheck_failed')] }))
      .toBe('IGNITING')
    expect(stateOf({ mission: mission({ phase: 'running' }), events: [event('precheck_failed')] })).toBe('RUNNING')
    expect(stateOf({ events: [event('precheck_failed'), event('contract_proposed')] })).toBe('IGNITING')
    expect(stateOf({ events: [event('precheck_failed'), event('ignited')] })).toBe('RUNNING')
  })

  it('folds events in timestamp order even when the caller supplies them newest-first', () => {
    const earlier = '2026-11-30T12:00:00+08:00'
    const later = '2026-11-30T12:05:00+08:00'
    expect(stateOf({
      mission: mission({ contract: contract('auto') }),
      events: [event('mission_resumed', undefined, later), event('mission_paused', undefined, earlier)],
    })).toBe('RUNNING')
    expect(project({ events: [event('report_received', '新的', later), event('started', '旧的', earlier)] }).microReport).toBe('新的')
  })

  it('folds pause/resume and keeps PAUSED over other display states', () => {
    expect(stateOf({ mission: mission({ contract: contract('auto') }), events: [event('mission_paused')] })).toBe('PAUSED')
    expect(stateOf({ mission: mission({ contract: contract('auto') }), events: [event('mission_paused'), event('mission_resumed')] }))
      .toBe('RUNNING')
    expect(stateOf({ events: [event('precheck_failed'), event('mission_paused')] })).toBe('PAUSED')
    expect(stateOf({ mission: mission({ contract: contract('auto') }), events: [event('mission_paused'), event('budget_halted')] }))
      .toBe('BUDGET_HALTED')
  })

  it('shows WAITING_HUMAN for uncleared attention and clears it on attention_cleared', () => {
    const waiting = project({ mission: mission({ contract: contract('auto') }), events: [event('attention_set', '需要选择发布方案')] })
    expect(waiting).toMatchObject({ state: 'WAITING_HUMAN', color: 'orange', waiting: 1 })
    expect(waiting.buttons.map(item => item.label)).toEqual(['查看/去拍板'])
    expect(stateOf({ mission: mission({ contract: contract('auto') }), events: [event('attention_set'), event('attention_cleared')] }))
      .toBe('RUNNING')
  })

  it('keeps attention as a badge while PAUSED or BUDGET_HALTED owns the display', () => {
    const paused = project({
      mission: mission({ contract: contract('auto') }),
      events: [event('attention_set'), event('attention_set'), event('attention_cleared'), event('mission_paused')],
    })
    expect(paused).toMatchObject({ state: 'PAUSED', color: 'grey', waiting: 1 })
    expect(paused.buttons.map(item => item.label)).toEqual(['恢复', '停止使命'])
    expect(stateOf({ events: [event('attention_set'), event('budget_halted')] })).toBe('BUDGET_HALTED')
  })

  it('shows PENDING_ACCEPT for a delivery, with no buttons on the living card', () => {
    const card = project({ mission: mission({ contract: contract('auto') }), events: [event('acceptance_requested', '已交付第 1 轮')] })
    expect(card).toMatchObject({ state: 'PENDING_ACCEPT', color: 'green', buttons: [] })
    expect(elementsOf(card).some(element => element.tag === 'button')).toBe(false)
    expect(stateOf({ mission: mission({ contract: contract('auto') }), events: [event('acceptance_requested'), event('acceptance_passed')] }))
      .toBe('RUNNING')
    expect(stateOf({ mission: mission({ contract: contract('auto') }), events: [event('acceptance_requested'), event('acceptance_rejected')] }))
      .toBe('RUNNING')
  })

  it('prefers PENDING_ACCEPT over an attention badge, because the acceptance card owns the decision', () => {
    const card = project({
      mission: mission({ contract: contract('auto') }),
      events: [event('attention_set'), event('acceptance_requested')],
    })
    expect(card).toMatchObject({ state: 'PENDING_ACCEPT', waiting: 1 })
  })

  it('lets CLOSED win over every other flag, from the event or the persisted status', () => {
    expect(stateOf({
      mission: mission({ contract: contract('auto') }),
      events: [event('attention_set'), event('budget_halted'), event('mission_paused'), event('mission_closed')],
    })).toBe('CLOSED')
    expect(stateOf({ mission: mission({ status: 'closed' }), events: [event('budget_halted'), event('mission_paused')] }))
      .toBe('CLOSED')
    expect(stateOf({ mission: mission({ phase: 'superseded', contract: contract('auto') }) })).toBe('CLOSED')
    const closed = project({ mission: mission({ status: 'closed' }) })
    expect(closed).toMatchObject({ color: 'grey' })
    expect(closed.buttons.map(item => [item.label, item.action])).toEqual([['时间轴', 'mission.timeline']])
    expect(closed.waiting).toBeUndefined()
    expect(project({ mission: mission({ status: 'closed' }), events: [event('attention_set')] }).waiting).toBeUndefined()
  })
})

describe('card model assembly', () => {
  it('takes the latest human summary and truncates it to 60 characters', () => {
    expect(project({ events: [event('started', '先跑预检'), event('report_received', '预检通过')] }).microReport).toBe('预检通过')
    const long = project({ events: [event('started', '长'.repeat(80))] }).microReport!
    expect([...long]).toHaveLength(60)
    expect(long.endsWith('…')).toBe(true)
    expect(project({ events: [event('started')] }).microReport).toBeUndefined()
    expect(project({ events: [event('started', '   ')] }).microReport).toBeUndefined()
  })

  it('counts task/review progress and renders at most two running nodes, ordered by priority', () => {
    const card = project({
      mission: mission({ contract: contract('auto') }),
      nodes: [
        node('n-low', { priority: 1 }),
        node('n-high', { priority: 9, attempts: [{ n: 1, executor: 'codex', runIds: [], startedAt: UPDATED_AT }] }),
        node('n-mid', { priority: 5, executorExpected: 'claude' }),
        node('n-done', { phase: 'completed' }),
        node('goal', { kind: 'goal', phase: 'running', priority: 99 }),
        node('plan', { kind: 'plan', phase: 'completed', priority: 99 }),
      ],
    })
    expect([card.done, card.total]).toEqual([1, 4])
    expect(card.running).toEqual([
      { nodeId: 'n-high', executor: 'codex', action: '任务 n-high' },
      { nodeId: 'n-mid', executor: 'claude', action: '任务 n-mid' },
    ])
    expect(card.running.map(item => item.nodeId)).not.toContain('goal')
  })

  it('prefers the live attempt executor and bounds a long action to 32 characters', () => {
    const card = project({
      nodes: [node('n1', {
        title: '题'.repeat(50),
        executorExpected: 'expected',
        attempts: [
          { n: 1, executor: 'old', runIds: [], startedAt: '2026-11-30T10:00:00+08:00', endedAt: '2026-11-30T10:30:00+08:00' },
          { n: 2, executor: 'codex', runIds: [], startedAt: '2026-11-30T11:00:00+08:00' },
        ],
      })],
    })
    expect(card.running[0]).toMatchObject({ executor: 'codex' })
    expect([...card.running[0]!.action]).toHaveLength(32)
  })

  it('passes absolute time through and normalizes pool lights deterministically', () => {
    const card = project({
      pools: [{ poolId: 'pool-b', level: 'red' }, { poolId: 'pool-a', level: 'yellow' }, { poolId: 'pool-a', level: 'green' }],
    })
    expect(card.updatedAt).toBe(UPDATED_AT)
    expect(card.poolLights).toEqual([{ poolId: 'pool-a', level: 'yellow' }, { poolId: 'pool-b', level: 'red' }])
  })
})

describe('state buttons', () => {
  const cases: Array<[CardState, Parameters<typeof input>[0], string[]]> = [
    ['PREPARING', {}, ['取消']],
    ['PRECHECK_FAILED', { events: [event('precheck_failed')] }, ['重新预检', '放弃']],
    ['IGNITING', { mission: mission({ contract: contract('explicit', 3) }) }, ['立刻发车', '改假设', '先停一下']],
    ['RUNNING', { mission: mission({ contract: contract('auto') }) }, ['暂停派单', '时间轴']],
    ['PAUSED', { mission: mission({ contract: contract('auto') }), events: [event('mission_paused')] }, ['恢复', '停止使命']],
    ['WAITING_HUMAN', { events: [event('attention_set')] }, ['查看/去拍板']],
    ['BUDGET_HALTED', { events: [event('budget_halted')] }, ['看账单', '收尾']],
    ['PENDING_ACCEPT', { mission: mission({ contract: contract('auto') }), events: [event('acceptance_requested')] }, []],
    ['CLOSED', { mission: mission({ status: 'closed' }) }, ['时间轴']],
  ]

  it.each(cases)('%s gets the Chinese buttons designed for it', (state, options, labels) => {
    const card = project(options)
    expect(card.state).toBe(state)
    expect(card.buttons.map(item => item.label)).toEqual(labels)
    for (const item of card.buttons) {
      expect(item.payload.missionId).toBe('mi_1')
      expect(item.action).toMatch(/^[a-z]+\.[a-z]+$/)
    }
  })

  it('carries the contract or graph revision the action must validate', () => {
    const igniting = project({ mission: mission({ contract: contract('explicit', 3) }) })
    expect(igniting.buttons.map(item => item.payload)).toEqual([
      { missionId: 'mi_1', contractVersion: 3 },
      { missionId: 'mi_1', contractVersion: 3 },
      { missionId: 'mi_1', contractVersion: 3 },
    ])
    const running = project({ mission: mission({ contract: contract('auto') }) })
    expect(running.buttons[0]!.payload).toEqual({ missionId: 'mi_1', graphRevision: 7 })
  })

  it('keeps decision_id off every preflight button', () => {
    const preflight = [...project().buttons, ...project({ events: [event('precheck_failed')] }).buttons]
    expect(preflight.length).toBeGreaterThan(0)
    for (const item of preflight) {
      expect(item.payload).not.toHaveProperty('decisionId')
      expect(item.payload).not.toHaveProperty('decision_id')
    }
  })
})

describe('Feishu card JSON 2.0', () => {
  const card = (overrides: Partial<CardModel> = {}): CardModel => ({
    ...project({
      mission: mission({ contract: contract('auto') }),
      nodes: [node('n1', { phase: 'completed' }), node('n2', { executorExpected: 'codex' })],
      pools: [{ poolId: 'pool-a', level: 'green' }],
      events: [event('started', '预检通过')],
    }),
    ...overrides,
  })

  it('emits the 2.0 envelope with the contract header and body lines', () => {
    const json = projector.toFeishuCard(card())
    expect(json.schema).toBe('2.0')
    expect(json.config).toEqual({ update_multi: true })
    expect(json.i18n_elements).toEqual({})
    expect(json.header).toEqual({
      title: { tag: 'plain_text', content: 'M-04 · 接入体验层' },
      template: 'turquoise',
    })
    const elements = (json.body as { elements: Array<Record<string, unknown>> }).elements
    expect(elements[0]).toEqual({ tag: 'markdown', content: '**执行中**' })
    expect(elements[1]).toEqual({ tag: 'markdown', content: '**✓ 1/2**' })
    expect(elements[2]).toEqual({ tag: 'markdown', content: '▶ codex · 任务 n2' })
    expect(elements.some(element => element.content === '微语：预检通过')).toBe(true)
    expect(elements.some(element => String(element.content).startsWith('池灯：pool-a 🟢'))).toBe(true)
    expect(String(elements.at(-1)?.content)).toMatch(/^更新于 \d{2}-\d{2} \d{2}:\d{2}$/)
  })

  it('places the action and payload together in the Card 2.0 callback behavior', () => {
    const json = projector.toFeishuCard(card())
    const buttons = (json.body as { elements: Array<Record<string, unknown>> }).elements.filter(element => element.tag === 'button')
    expect(buttons.map(button => (button.text as { content: string }).content)).toEqual(['暂停派单', '时间轴'])
    expect(buttons[0]!.behaviors).toEqual([{ type: 'callback', value: { missionId: 'mi_1', graphRevision: 7, action: 'mission.pause' } }])
    expect(buttons[1]!.behaviors).toEqual([{ type: 'callback', value: { missionId: 'mi_1', action: 'mission.timeline' } }])
  })

  it('maps every derived state onto its designed color inside the official header.template enum', () => {
    const allowed = new Set(['blue', 'wathet', 'turquoise', 'orange', 'red', 'grey', 'green'])
    const states: Array<[CardState, Parameters<typeof input>[0], string]> = [
      ['PREPARING', {}, 'wathet'],
      ['PRECHECK_FAILED', { events: [event('precheck_failed')] }, 'orange'],
      ['IGNITING', { mission: mission({ contract: contract('explicit') }) }, 'blue'],
      ['RUNNING', { mission: mission({ contract: contract('auto') }) }, 'turquoise'],
      ['PAUSED', { mission: mission({ contract: contract('auto') }), events: [event('mission_paused')] }, 'grey'],
      ['WAITING_HUMAN', { events: [event('attention_set')] }, 'orange'],
      ['BUDGET_HALTED', { events: [event('budget_halted')] }, 'red'],
      ['PENDING_ACCEPT', { mission: mission({ contract: contract('auto') }), events: [event('acceptance_requested')] }, 'green'],
      ['CLOSED', { mission: mission({ status: 'closed' }) }, 'grey'],
    ]
    for (const [state, options, color] of states) {
      const projected = project(options)
      expect(projected.state).toBe(state)
      expect(projected.color).toBe(color)
      const template = (projector.toFeishuCard(projected).header as { template: string }).template
      expect(template).toBe(color)
      expect(allowed.has(template)).toBe(true)
    }
    const unknown = (projector.toFeishuCard(card({ color: 'purple' })).header as { template: string }).template
    expect(unknown).toBe('grey')
  })

  it('renders the attention badge under PAUSED, BUDGET_HALTED and PENDING_ACCEPT', () => {
    for (const state of ['PAUSED', 'BUDGET_HALTED', 'PENDING_ACCEPT'] as const) {
      const elements = elementsOf(card({ state, waiting: 2 }))
      expect(elements.some(element => element.content === '待拍板 2 项')).toBe(true)
    }
    const human = elementsOf(card({ state: 'WAITING_HUMAN', waiting: 2 }))
    expect(human.some(element => element.content === '**待拍板 2 项**')).toBe(true)
    expect(human.some(element => element.content === '待拍板 2 项')).toBe(false)
  })

  it('shows the absolute Beijing update time independent of the host timezone', () => {
    expect(elementsOf(card()).at(-1)).toEqual({ tag: 'markdown', content: '更新于 11-30 14:05' })
    expect(elementsOf(card({ updatedAt: '2026-11-30T06:05:00Z' })).at(-1))
      .toEqual({ tag: 'markdown', content: '更新于 11-30 14:05' })
    expect(elementsOf(card({ updatedAt: '2026-12-01T00:30:00+08:00' })).at(-1))
      .toEqual({ tag: 'markdown', content: '更新于 12-01 00:30' })
  })
})

describe('30 KB truncation', () => {
  const card = (overrides: Partial<CardModel> = {}): CardModel => ({
    ...project({ mission: mission({ contract: contract('auto') }) }),
    ...overrides,
  })

  it('drops the detail line first, keeping the micro report and buttons', () => {
    const rendered = projector.toFeishuCard(card({
      repos: ['仓'.repeat(30_000)],
      microReport: '预检通过',
      buttons: [{ id: 'timeline', label: '时间轴', action: 'mission.timeline', payload: { missionId: 'mi_1' } }],
    }))
    const elements = (rendered.body as { elements: Array<Record<string, unknown>> }).elements
    expect(sizeOf(rendered)).toBeLessThanOrEqual(30 * 1024)
    expect(elements.some(element => String(element.content).startsWith('仓库：'))).toBe(false)
    expect(elements.some(element => element.content === '微语：预检通过')).toBe(true)
    expect(elements.some(element => element.tag === 'button')).toBe(true)
  })

  it('drops the micro report next when it alone overflows the card', () => {
    const rendered = projector.toFeishuCard(card({
      microReport: '细'.repeat(20_000),
      buttons: [{ id: 'timeline', label: '时间轴', action: 'mission.timeline', payload: { missionId: 'mi_1' } }],
    }))
    const elements = (rendered.body as { elements: Array<Record<string, unknown>> }).elements
    expect(sizeOf(rendered)).toBeLessThanOrEqual(30 * 1024)
    expect(elements.some(element => String(element.content).startsWith('微语：'))).toBe(false)
    expect(elements.some(element => element.tag === 'button')).toBe(true)
  })

  it('drops the buttons last and keeps the header and every core line', () => {
    const buttons = Array.from({ length: 2_000 }, (_, index) => ({
      id: `b${index}`, label: `按钮 ${index}`, action: 'mission.timeline', payload: { missionId: 'mi_1' },
    }))
    const rendered = projector.toFeishuCard(card({ buttons }))
    const elements = (rendered.body as { elements: Array<Record<string, unknown>> }).elements
    expect(sizeOf(rendered)).toBeLessThanOrEqual(30 * 1024)
    expect(rendered.header).toEqual({ title: { tag: 'plain_text', content: 'M-04 · 接入体验层' }, template: 'turquoise' })
    expect(elements.some(element => element.tag === 'button')).toBe(false)
    expect(elements[0]).toEqual({ tag: 'markdown', content: '**执行中**' })
  })

  it('caps pool lights and shortens an oversized title as the last resort, still under 30 KB', () => {
    const poles = Array.from({ length: 100 }, (_, index) => ({ poolId: `pool-${index}`, level: 'green' as const }))
    const lights = projector.toFeishuCard(card({ poolLights: poles }))
    const lightLine = (lights.body as { elements: Array<Record<string, unknown>> }).elements.find(element => String(element.content).startsWith('池灯：'))
    expect(String(lightLine?.content)).toContain('+88')

    const huge = projector.toFeishuCard(card({ title: '题'.repeat(40_000) }))
    const header = huge.header as { title: { content: string } }
    expect(sizeOf(huge)).toBeLessThanOrEqual(30 * 1024)
    expect(header.title.content.startsWith('M-04 · ')).toBe(true)
    expect(header.title.content.endsWith('…')).toBe(true)
  })

  it('keeps the 30 KB promise for adversarial pool ids, executors and timestamps', () => {
    const pool = projector.toFeishuCard(card({ poolLights: [{ poolId: 'p'.repeat(40_000), level: 'green' }] }))
    expect(sizeOf(pool)).toBeLessThanOrEqual(30 * 1024)
    const poolLine = (pool.body as { elements: Array<Record<string, unknown>> }).elements
      .find(element => String(element.content).startsWith('池灯：'))
    expect(poolLine?.content).toBe(`池灯：${'p'.repeat(23)}… 🟢`)

    const running = projector.toFeishuCard(card({
      state: 'RUNNING',
      running: [{ nodeId: 'n1', executor: 'e'.repeat(40_000), action: '做事' }],
    }))
    expect(sizeOf(running)).toBeLessThanOrEqual(30 * 1024)
    const runLine = (running.body as { elements: Array<Record<string, unknown>> }).elements
      .find(element => String(element.content).startsWith('▶ '))
    expect(String(runLine?.content)).toContain('…')

    const badTime = projector.toFeishuCard(card({ updatedAt: 'x'.repeat(40_000) }))
    expect(sizeOf(badTime)).toBeLessThanOrEqual(30 * 1024)
    expect(String((badTime.body as { elements: Array<Record<string, unknown>> }).elements.at(-1)?.content))
      .toHaveLength('更新于 '.length + 32)
  })
})
