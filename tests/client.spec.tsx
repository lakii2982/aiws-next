// @vitest-environment jsdom
import { act, useState, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ApiError, caller, usePoll } from '../src/client/api.ts'
import { apply, inject } from '../src/client/index.tsx'
import { MANAGER_NAV_EVENT, MANAGER_ROUTE_KEY } from '../src/client/route.ts'
import { zh } from '../src/client/locales.ts'
import { SettingsSchema } from '../src/policy.ts'
import type { PanelSnapshot } from '../src/workmode/panel.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

type Entry = { options: { name: string; id?: string; key?: string; order?: number; locale?: string; label?: string | (() => string); inject?: (id: string) => Record<string, unknown> }; component: ComponentType<Record<string, unknown>> }
const t = ((key: keyof typeof zh) => zh[key] ?? key) as never
function fixture(listed: string[], call = vi.fn()) {
  const entries: Entry[] = []
  const dictionaries: Record<string, unknown> = {}
  const ctx = {
    slots: { inject: (_name: string, register: () => void) => register(), register: (options: Entry['options'], component: Entry['component']) => { entries.push({ options, component }); return () => {} } },
    locale: { register: (ns: string, value: unknown) => { dictionaries[ns] = value; return () => {} }, bind: () => t },
    effect: (effect: () => unknown) => { effect() },
    sessions: { list: { getSnapshot: () => ({ phase: 'ready', byId: Object.fromEntries(listed.map(id => [id, {}])) }) }, refresh: vi.fn(async () => {}) },
    connection: { isLoopback: true, rpc: { call }, state: { subscribe: () => () => {}, getSnapshot: () => 'connected' } },
    uiWorkspace: { openSession: vi.fn(), startSession: vi.fn() },
    layout: { selectPanel: vi.fn() },
    // Omit config form service so Deployment renders read-only.
    get: () => undefined,
  }
  apply(ctx as never)
  const entry = (name: string) => entries.find(item => item.options.name === name)!
  return { ctx, entries, dictionaries, main: entry('main'), nav: entry('sidebar.panellist') }
}
async function render(entry: Entry, props: Record<string, unknown>) {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  await act(async () => { root.render(<entry.component {...props} />) })
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  return { container, dispose: () => { act(() => { root.unmount() }); container.remove() } }
}
const openMaster = async (container: HTMLElement) => {
  const button = [...container.querySelectorAll('button')].find(item => item.textContent === zh.openMaster)!
  await act(async () => { button.click() })
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}
const serve = () => vi.stubGlobal('fetch', vi.fn(async (url: string) => {
  if (url === '/orchestrator/mode') return Response.json({ mode: 'standalone' })
  const path = new URL(url, 'http://127.0.0.1').pathname.replace('/orchestrator/api/', '')
  if (path === 'overview') return Response.json({ problems: [], person: [], executor: { running: 0, queued: 0, maxWorkers: 3, idle: 0 }, flow: { triggers: 0, filtered: 0, judged: 0, accepted: 0, evaluating: 0 }, policyVersion: 'v' })
  if (path === 'state') return Response.json({ masterId: 'master', settings: SettingsSchema.parse({}), revisions: { policy: 0, eval: 0, executor: 0 }, sources: [], policy_version: 'v', health: {}, outgoing: [], load: { running: 0, queued: 0 },
    setup: { machine: { stateDir: '/srv/state', worktreeRoot: '/srv/state/worktrees', blockedCommands: [], promptMaxChars: 100000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15000 }, problem: null, feishuProblem: null, accounts: null } })
  return Response.json({ error: 'unavailable' }, { status: 503 })
}))
afterEach(() => { vi.unstubAllGlobals() })

it('registers the native task view and Local Agents settings beside the existing panels', () => {
  const { entries, dictionaries, main, nav } = fixture([])
  expect(entries.map(entry => entry.options.name)).toEqual(['conversation.view', 'settings.section', 'main', 'sidebar.panellist', 'plugins.row.config'])
  expect(entries[0]!.options).toMatchObject({ id: 'aiws-work-flow', order: 50, label: '任务流程图' })
  expect(entries[1]!.options).toMatchObject({ id: 'aiws-local-agents', label: '本地代理' })
  expect(entries[4]!.options).toMatchObject({ key: 'aiws-next#aiws-next', locale: 'dshSuperagent' })
  expect(Object.keys(dictionaries)).toEqual(['dshSuperagent'])
  expect(main.options).toMatchObject({ key: 'aiws-next', locale: 'dshSuperagent' })
  expect(nav.options).toMatchObject({ id: 'aiws-next', order: 10, locale: 'dshSuperagent' })
  expect(typeof nav.options.label === 'function' && nav.options.label()).toBe('AIWS NEXT')
  expect(inject).toContain('layout')
})

it('only reads the flow when mounted, scopes each call to its current session and cancels on close', async () => {
  const call = vi.fn(async (_path: string, _name: string, { args }: { args: { sessionId: string } }, _signal: AbortSignal) => ({
    ok: true,
    value: args.sessionId === 'opened'
      ? { state: 'bound', jid: 'JOB-0123', snapshot: { title: '已接单任务', version: 0, status: '等待制定计划', nodes: [], edges: [] } }
      : { state: 'unbound' },
  }))
  const { entries } = fixture([], call as never)
  const flow = entries.find(entry => entry.options.id === 'aiws-work-flow')!
  expect(call).not.toHaveBeenCalled()
  const opened = await render(flow, flow.options.inject!('opened'))
  try {
    expect(opened.container.textContent).toContain('JOB-0123')
    expect(opened.container.textContent).toContain('正在等待计划')
    expect(call).toHaveBeenCalledExactlyOnceWith('/api', 'aiwsFlow/snapshot', { args: { sessionId: 'opened' } }, expect.any(AbortSignal))
  } finally { opened.dispose() }
  expect(call.mock.calls[0]![3].aborted).toBe(true)
  const unbound = await render(flow, flow.options.inject!('new'))
  try {
    expect(unbound.container.textContent).toContain('当前会话尚未接单')
    expect(unbound.container.textContent).not.toContain('JOB-0123')
    expect(call).toHaveBeenLastCalledWith('/api', 'aiwsFlow/snapshot', { args: { sessionId: 'new' } }, expect.any(AbortSignal))
  } finally { unbound.dispose() }
})

it('counts steps and opens the active or earliest available node in dependency order', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  const snapshot: PanelSnapshot = {
    title: '会议纪要', status: '等待下一步', version: 1,
    nodes: ['accept', 'intel', 'classify'].map(id => ({
      id, title: id, agent: 'DSH', source: 'DSH', status: 'queued', label: '等待前置',
    })),
    edges: [{ from: 'classify', to: 'intel' }, { from: 'intel', to: 'accept' }],
  }
  const call = vi.fn(async () => ({ ok: true, value: { state: 'bound', jid: 'JOB-0123', snapshot: structuredClone(snapshot) } }))
  const { entries } = fixture([], call)
  const flow = entries.find(entry => entry.options.id === 'aiws-work-flow')!
  const view = await render(flow, flow.options.inject!('opened'))
  try {
    const details = () => view.container.querySelector('.awf-details h3')?.textContent
    const refresh = () => act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
    expect(view.container.querySelector('.awf-header')?.textContent).toContain('共 3 步')
    expect(details()).toBe('classify')
    Object.assign(snapshot.nodes[2]!, { status: 'done', label: '已验收' })
    Object.assign(snapshot.nodes[1]!, { label: '待开始' })
    await refresh()
    expect(details()).toBe('intel')
    Object.assign(snapshot.nodes[0]!, { status: 'running', label: '执行中' })
    await refresh()
    expect(details()).toBe('accept')
    const classify = view.container.querySelector<HTMLButtonElement>('.awf-node:first-of-type')!
    await act(async () => { classify.click() })
    await refresh()
    expect(details()).toBe('classify')
  } finally {
    view.dispose()
    vi.useRealTimers()
  }
})

it('reads back add and remove results through the host RPC in the native settings entry', async () => {
  let enabled = false
  const call = vi.fn(async (_path: string, method: string, { args }: { args: { id?: string; enabled?: boolean; probe?: boolean } }) => {
    if (method === 'aiwsFlow/setAgent') {
      expect(args.id).toBe('codex')
      enabled = args.enabled!
      return { ok: true, value: true }
    }
    return { ok: true, value: [{ id: 'codex', name: 'Codex', protocol: 'CLI', available: true, enabled,
      ...(args.probe ? { version: 'codex 1.0', credential: 'saved-login' } : {}) }] }
  })
  const { entries } = fixture([], call as never)
  const view = await render(entries.find(entry => entry.options.id === 'aiws-local-agents')!, {})
  try {
    const select = (label: string) => view.container.querySelector<HTMLButtonElement>('button[aria-label="' + label + '"]')!
    await act(async () => { select('添加 Codex').click() })
    expect(view.container.textContent).toContain('已添加 Codex')
    await act(async () => { select('移除 Codex').click() })
    expect(view.container.textContent).toContain('已移除 Codex')
    expect(call.mock.calls.map(([, method]) => method)).toEqual([
      'aiwsFlow/listAgents', 'aiwsFlow/setAgent', 'aiwsFlow/listAgents', 'aiwsFlow/setAgent', 'aiwsFlow/listAgents',
    ])
    const check = [...view.container.querySelectorAll('button')].find(button => button.textContent?.trim() === '检查连接')!
    await act(async () => { check.click() })
    expect(call).toHaveBeenLastCalledWith('/api', 'aiwsFlow/listAgents', { args: { probe: true } }, expect.any(AbortSignal))
    expect(view.container.textContent).toContain('codex 1.0 · 发现本地登录凭据')
  } finally { view.dispose() }
})

it('opens only daily work and local-agent controls in the daily sidebar panel', async () => {
  const fetchMode = vi.fn(async () => Response.json({ mode: 'daily' }))
  vi.stubGlobal('fetch', fetchMode)
  const call = vi.fn().mockResolvedValue({ ok: true, value: [] })
  const { ctx, main } = fixture([], call)
  const view = await render(main, { t })
  try {
    expect(view.container.textContent).toContain('任务流程图')
    expect(view.container.textContent).toContain('本地代理')
    expect(fetchMode.mock.calls).toHaveLength(1)
    const start = [...view.container.querySelectorAll('button')].find(button => button.textContent === '进入工作主控')!
    await act(async () => { start.click() })
    expect(ctx.uiWorkspace.startSession).toHaveBeenCalledExactlyOnceWith(undefined, { agentPreset: 'aiws-next-work-controller' })
  } finally { view.dispose() }
})

it('opens the exact manager area from native plugin settings and preserves it for the mounted panel', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/orchestrator/mode'
    ? Response.json({ mode: 'manager' }) : Response.json({ revision: 1, repositories: [], bindings: [], chats: {},
      bot: null, botCli: '', workspaces: [], health: {}, pending: [] })))
  const { ctx, entries } = fixture([])
  const routed = vi.fn()
  window.addEventListener(MANAGER_NAV_EVENT, routed)
  const view = await render(entries.find(entry => entry.options.name === 'plugins.row.config')!, { t, view: 'page' })
  try {
    const shortcut = [...view.container.querySelectorAll<HTMLButtonElement>('.dt-plugin-link')]
      .find(button => button.textContent?.includes('群聊与工作入口'))!
    await act(async () => { shortcut.click() })
    expect(ctx.layout.selectPanel).toHaveBeenCalledExactlyOnceWith('aiws-next')
    expect(routed).toHaveBeenCalledOnce()
    expect(JSON.parse(sessionStorage.getItem(MANAGER_ROUTE_KEY)!)).toMatchObject({ route: { page: 'manager', query: { area: 'bindings' } } })
  } finally { view.dispose(); window.removeEventListener(MANAGER_NAV_EVENT, routed); sessionStorage.removeItem(MANAGER_ROUTE_KEY) }
})

it('opens a listed Session through the workspace from the main panel', async () => {
  serve()
  const { ctx, main } = fixture(['master'])
  const view = await render(main, { t })
  await openMaster(view.container)
  expect(ctx.uiWorkspace.openSession).toHaveBeenCalledExactlyOnceWith('master')
  view.dispose()
})

it('reports a Session missing from the catalog in the interface language', async () => {
  serve()
  const { ctx, main } = fixture([])
  const view = await render(main, { t })
  await openMaster(view.container)
  expect(ctx.uiWorkspace.openSession).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain(zh.sessionNotListed)
  view.dispose()
})

it('polls one request at a time, keeps the data while new dependencies load, and polls less while hidden', async () => {
  vi.useFakeTimers()
  const calls: { limit: number; done: (value: string[]) => void }[] = []
  let shown: { data?: string[]; limit: number } = { limit: 0 }
  let setLimit = (_limit: number) => {}
  function Harness() {
    const [limit, update] = useState(1)
    setLimit = update
    const { data } = usePoll(() => new Promise<string[]>(done => { calls.push({ limit, done }) }), [limit], 1000)
    shown = { ...data ? { data } : {}, limit }
    return null
  }
  const container = document.createElement('div')
  const root = createRoot(container)
  await act(async () => { root.render(<Harness />) })
  expect(calls).toHaveLength(1)
  // A slow response holds the next poll back instead of overlapping.
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(calls).toHaveLength(1)
  await act(async () => { calls[0]!.done(['a']) })
  expect(shown.data).toEqual(['a'])
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(calls).toHaveLength(2)
  await act(async () => { setLimit(2) })
  expect(shown).toEqual({ data: ['a'], limit: 2 })
  await act(async () => { calls[2]!.done(['a', 'b']) })
  expect(shown.data).toEqual(['a', 'b'])
  // A late response to the superseded request must not replace the newer result.
  await act(async () => { calls[1]!.done(['stale']) })
  expect(shown.data).toEqual(['a', 'b'])
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  await act(async () => { calls[3]!.done(['a', 'b']) })
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(calls).toHaveLength(4)
  hidden.mockRestore()
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(calls).toHaveLength(5)
  act(() => { root.unmount() })
  vi.useRealTimers()
})

it('tells a aiws-next that does not answer from a record it does not have, and words each failure by what failed', async () => {
  const messages = { offline: 'offline', notRunning: 'not running', serverError: (status: number) => `server ${status}`,
    requestFailed: (status: number) => `request ${status}`, setup: () => 'setup', user: ({ code }: { code: string }) => `user ${code}` }
  const call = caller(() => messages)
  const failure = async (answer: () => Promise<Response>) => {
    vi.stubGlobal('fetch', vi.fn(answer))
    const error = await call('GET tickets/:id', { id: 't1' }).then(() => undefined, (thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(ApiError)
    const { message, status, missing, details } = error as ApiError
    return { message, status, missing, unreachable: !!details.unreachable }
  }
  expect(await failure(async () => { throw new TypeError('Failed to fetch') })).toEqual({ message: 'offline', status: 0, missing: false,
    unreachable: true })
  // DSH's web server answers an empty 404 while aiws-next's routes are unregistered.
  expect(await failure(async () => new Response(null, { status: 404 }))).toEqual({ message: 'not running', status: 404, missing: false,
    unreachable: true })
  expect(await failure(async () => new Response(null, { status: 502 }))).toEqual({ message: 'server 502', status: 502, missing: false,
    unreachable: true })
  expect(await failure(async () => new Response('<html>Bad request</html>', { status: 400 }))).toEqual({ message: 'request 400',
    status: 400, missing: false, unreachable: false })
  expect(await failure(async () => Response.json({ error: 'Unknown ticket', code: 'unknownTicket' }, { status: 404 }))).toEqual({
    message: 'user unknownTicket', status: 404, missing: true, unreachable: false })
})
