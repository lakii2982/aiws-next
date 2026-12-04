import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { baseViewSource, OfficeBaseViews } from '../../src/office/base-view.ts'
import { sha256 } from '../../src/office/files.ts'
import { OfficeHost } from '../../src/office/host.ts'

const source = baseViewSource.parse({
  id: 'on-sale', baseToken: 'bascSynthetic', tableId: 'tblSynthetic', viewId: 'vewOnSale',
  fieldIds: ['fldStatus', 'fldPrice'], requiredSelect: { fieldId: 'fldStatus', option: '在售' }, pageSize: 2,
})
const signal = new AbortController().signal
type Row = { record_id: string; 状态: string[]; 价格: number | null }
const row = (id: number, status = '在售'): Row => ({ record_id: `rec${id}`, 状态: [status], 价格: null })

async function exportPage(cwd: string, offset: number, rows: Row[], options: {
  rev?: number; more?: boolean; bom?: boolean; scope?: string; view?: string; count?: number
} = {}) {
  const records = (options.bom ? '\uFEFF' : '') + rows.map(record => JSON.stringify(record) + '\n').join('')
  const manifest = {
    manifest_version: 'v1', format: 'ndjson', base_token: source.baseToken, table_id: source.tableId,
    rev: options.rev ?? 87, offset: offset || undefined, requested_limit: source.pageSize,
    has_more: options.more ?? false, next_offset: options.more ? offset + rows.length : undefined,
    query_context: { record_scope: options.scope ?? 'view_filtered_records', field_scope: 'selected_fields', view_id: options.view ?? source.viewId },
    records_count: options.count ?? rows.length, record_file_size_bytes: Buffer.byteLength(records),
    record_file: join(cwd, 'records.ndjson'), manifest_file: join(cwd, 'records.manifest.json'),
    columns: { record_id: { physical_type: 'string' }, 状态: { field_id: 'fldStatus', field_type: 'select' }, 价格: { field_id: 'fldPrice', field_type: 'number' } },
  }
  await writeFile(manifest.record_file, records)
  await writeFile(manifest.manifest_file, JSON.stringify(manifest))
  return JSON.stringify(manifest)
}

describe('Native worker Base reads', () => {
  let cwd: string
  beforeEach(async () => { cwd = await realpath(await mkdtemp(join(tmpdir(), 'aiws-base-source-'))) })
  afterEach(async () => { await rm(cwd, { recursive: true, force: true }) })

  it('pins the registered view and keeps the prior page across a limit, a failed read and a new reader', async () => {
    const run = vi.fn().mockImplementationOnce(async (_args, stage) => exportPage(stage, 0, [row(1), row(2)], { more: true, bom: true }))
      .mockResolvedValueOnce(JSON.stringify({ ok: false, error: { code: 99991400, message: 'request trigger frequency limit' } }))
      .mockResolvedValueOnce(JSON.stringify({ ok: false, error: { code: 99991400 } }))
      .mockImplementationOnce(async (_args, stage) => exportPage(stage, 2, [row(3)]))
    const reader = new OfficeBaseViews(run, [0])
    const first = await reader.read(cwd, source, signal)
    expect(first).toMatchObject({ sourceId: source.id, viewId: source.viewId, state: 'reading', recordsCount: 2,
      chunk: { nextOffset: 2, revision: 87, records: 'sources/on-sale/0/records.ndjson' } })
    const prior = await readFile(join(cwd, 'sources/on-sale/0/records.ndjson'))
    expect(first.chunk?.sha256).toBe(sha256(prior))
    expect(await reader.preview(cwd, source, 0, 0, 1)).toMatchObject({ rows: [row(1)], next: 1, revision: 87 })
    await expect(reader.preview(cwd, source, 2, 0, 1)).rejects.toThrow()
    expect(await reader.read(cwd, source, signal)).toMatchObject({ state: 'blocked', recordsCount: 2, nextOffset: 2, code: 'RATE_LIMIT' })
    expect(await reader.diagnostics(cwd, source)).toMatchObject({ blocker: { code: 'RATE_LIMIT', offset: 2 } })
    const restarted = new OfficeBaseViews(run, [])
    const complete = await restarted.read(cwd, source, signal)
    expect(complete).toMatchObject({ state: 'complete', recordsCount: 3, chunk: { revision: 87, count: 1 } })
    expect(await restarted.read(cwd, source, signal)).toEqual(complete)
    expect(await readFile(join(cwd, 'sources/on-sale/0/records.ndjson'))).toEqual(prior)
    expect(await reader.preview(cwd, source, 2, 0, 1)).toMatchObject({ rows: [row(3)], next: null, revision: 87 })
    expect(run.mock.calls.map(([args]) => args[args.indexOf('--offset') + 1])).toEqual(['0', '2', '2', '2'])
    for (const [args] of run.mock.calls) expect(args).toEqual([
      'base', '+record-list', '--as', 'user', '--base-token', source.baseToken, '--table-id', source.tableId, '--view-id', source.viewId,
      '--field-id', 'fldStatus', '--field-id', 'fldPrice', '--offset', expect.any(String), '--limit', '2',
      '--format', 'ndjson', '--output', './records.ndjson',
    ])
    const events = join(cwd, 'sources/on-sale/events')
    const audited = await Promise.all((await readdir(events)).map(async name => JSON.parse(await readFile(join(events, name), 'utf8'))))
    expect(audited).toHaveLength(2)
    expect(audited).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceId: source.id, code: 'RATE_LIMIT', offset: 2, retryAfterMs: 0 }),
      expect.objectContaining({ sourceId: source.id, code: 'RATE_LIMIT', offset: 2 }),
    ]))
    const recovered = await restarted.diagnostics(cwd, source)
    expect(recovered.blocker).toBeUndefined()
    expect(recovered.history).toHaveLength(2)
  })

  it.each([
    ['all table', { scope: 'all_records' }, [row(1)], 'SOURCE_MISMATCH'],
    ['other view', { view: 'vewDifferent' }, [row(1)], 'SOURCE_MISMATCH'],
    ['wrong status', {}, [row(1, '停售')], 'COVERAGE_MISMATCH'],
    ['truncated file', { count: 2 }, [row(1)], 'INCOMPLETE_PAGE'],
    ['empty with more', { more: true }, [], 'INCOMPLETE_PAGE'],
  ] as const)('blocks %s without exposing an unverified export', async (_label, options, rows, code) => {
    const reader = new OfficeBaseViews(async (_args, stage) => exportPage(stage, 0, [...rows], options), [])
    expect(await reader.read(cwd, source, signal)).toMatchObject({ state: 'blocked', recordsCount: 0, nextOffset: 0, code })
    expect(await readdir(join(cwd, 'sources/on-sale'))).toEqual(['events'])
  })

  it('reports an unresolved source mismatch on the actual native run', async () => {
    const baseViews = new OfficeBaseViews(async (_args, stage) => exportPage(stage, 0, [row(1)], { scope: 'all_records' }), [])
    await baseViews.read(cwd, source, signal)
    const actual = { provider: 'dsh', agentId: 'native', runId: 'original-run' }
    const native = { inspect: vi.fn(async () => ({ state: 'failed', actual, reason: 'generic output missing' })) }
    const host = Object.assign(Object.create(OfficeHost.prototype), { native, baseViews }) as OfficeHost
    await expect(Reflect.get(host, 'inspectNative').call(host, {
      step: { baseViews: [source] }, outputLocation: join(cwd, 'outputs'),
    })).resolves.toMatchObject({ state: 'failed', actual, reason: expect.stringContaining('SOURCE_MISMATCH'),
      sourceReadIssues: [{ code: 'SOURCE_MISMATCH', offset: 0, viewId: source.viewId }] })
  })

  it.each([
    ['revision changed', { rev: 88 }, [row(3)], 'SOURCE_CHANGED'],
    ['overlapping record IDs', {}, [row(2)], 'INCOMPLETE_PAGE'],
  ] as const)('retains the first batch when %s', async (_label, options, rows, code) => {
    const run = vi.fn().mockImplementationOnce(async (_args, stage) => exportPage(stage, 0, [row(1), row(2)], { more: true }))
      .mockImplementationOnce(async (_args, stage) => exportPage(stage, 2, [...rows], options))
    const reader = new OfficeBaseViews(run, [])
    expect(await reader.read(cwd, source, signal)).toMatchObject({ state: 'reading' })
    expect(await reader.read(cwd, source, signal)).toMatchObject({ state: 'blocked', recordsCount: 2, nextOffset: 2, code })
    expect((await readdir(join(cwd, 'sources/on-sale'))).sort()).toEqual(['0', 'events'])
  })

  it('treats an unsuccessful envelope as an error before parsing files, but accepts a confirmed empty view', async () => {
    const run = vi.fn().mockResolvedValueOnce(JSON.stringify({ ok: false, error: { code: 1254302 } }))
      .mockImplementationOnce(async (_args, stage) => exportPage(stage, 0, []))
    const reader = new OfficeBaseViews(run, [])
    expect(await reader.read(cwd, source, signal)).toMatchObject({ state: 'blocked', code: 'READ_FAILED' })
    expect(await reader.read(cwd, source, signal)).toMatchObject({ state: 'complete', recordsCount: 0 })
  })

  it('serializes the host user identity across concurrent source requests', async () => {
    let active = 0
    const reader = new OfficeBaseViews(async (_args, stage) => {
      expect(++active).toBe(1)
      try { return await exportPage(stage, 0, [row(1)]) }
      finally { active-- }
    }, [])
    const both = await Promise.all([reader.read(cwd, source, signal), reader.read(cwd, { ...source, id: 'second-source' }, signal)])
    expect(both.map(result => result.state)).toEqual(['complete', 'complete'])
  })

  it('admits the tool only for a bound native assignment and checks the planned source ID', async () => {
    const agent = { id: 'native-child' }
    const dispatch = { step: { outputs: [], baseViews: [source] }, materials: [], artifacts: [], reviewArtifacts: [] }
    const assignment = { dispatch, work: { cwd, inputs: [] } }
    const read = vi.fn().mockResolvedValue({ state: 'complete' })
    const completed = vi.fn().mockResolvedValue(false)
    const workerReport = vi.fn().mockResolvedValue(undefined)
    const agents = new Map([[agent.id, agent]])
    const host = Object.assign(Object.create(OfficeHost.prototype), {
      native: { worker: () => assignment }, ctx: { agents }, baseViews: { read, completed }, files: { workerReport },
    }) as OfficeHost
    const tools = host.workerTools(agent as never)
    const tool = tools.find(entry => entry.name === 'step_read_base_view')!
    await expect(tool.execute({ sourceId: 'different-view' }, signal)).rejects.toThrow('未在本步骤登记')
    await expect(tool.execute({ sourceId: source.id, viewId: 'vewOverride' }, signal)).rejects.toThrow()
    expect(read).not.toHaveBeenCalled()
    await expect(tool.execute({ sourceId: source.id }, signal)).resolves.toEqual({ state: 'complete' })
    expect(read).toHaveBeenCalledWith(cwd, source, signal)
    const submit = tools.find(entry => entry.name === 'step_submit')!
    const report = { summary: '来源核对完毕', outputs: [] }
    await expect(submit.execute(report, signal)).rejects.toThrow('尚未完整核验')
    expect(workerReport).not.toHaveBeenCalled()
    completed.mockResolvedValue(true)
    await expect(submit.execute(report, signal)).resolves.toEqual({ recorded: true })
    agents.delete(agent.id)
    await expect(tool.execute({ sourceId: source.id }, signal)).rejects.toThrow('失去当前授权')
  })
})
