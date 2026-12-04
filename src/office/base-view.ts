import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdir, mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { pinFile, readRegularFile, sha256 } from './files.ts'

const fieldId = z.string().regex(/^fld[A-Za-z0-9]+$/u).max(128)
export const baseViewSource = z.object({
  id: z.string().regex(/^[A-Za-z][\w-]{0,60}$/u),
  baseToken: z.string().regex(/^[A-Za-z0-9]{8,128}$/u),
  tableId: z.string().regex(/^tbl[A-Za-z0-9]+$/u).max(128),
  viewId: z.string().regex(/^vew[A-Za-z0-9]+$/u).max(128),
  fieldIds: z.array(fieldId).min(1).max(50),
  requiredSelect: z.object({ fieldId, option: z.string().trim().min(1).max(200) }).strict().optional(),
  pageSize: z.number().int().min(1).max(500).optional(),
}).strict().refine(source => new Set(source.fieldIds).size === source.fieldIds.length
  && (!source.requiredSelect || source.fieldIds.includes(source.requiredSelect.fieldId)), {
  message: '字段 ID 应唯一，并包含必查状态字段。',
})

export type BaseViewSource = z.infer<typeof baseViewSource>

const summarySchema = z.object({
  records_count: z.number().int().nonnegative(), has_more: z.boolean(),
  record_file: z.string(), manifest_file: z.string(), record_file_size_bytes: z.number().int().nonnegative(),
  truncated: z.boolean().optional(),
})
const manifestSchema = summarySchema.extend({
  manifest_version: z.literal('v1'), format: z.literal('ndjson'),
  base_token: z.string(), table_id: z.string(), rev: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative().optional(), requested_limit: z.number().int().positive(),
  next_offset: z.number().int().nonnegative().optional(),
  query_context: z.object({ record_scope: z.string(), field_scope: z.string(), view_id: z.string().optional() }),
  columns: z.record(z.string(), z.object({ field_id: z.string().optional(), field_type: z.string().optional() })),
  ignored_fields: z.array(z.unknown()).optional(), record_not_found: z.array(z.unknown()).optional(),
})
const chunkSchema = z.object({
  sourceHash: z.string(), revision: z.number().int().nonnegative(), count: z.number().int().nonnegative(),
  sha256: z.string(), manifestSha256: z.string(), nextOffset: z.number().int().positive().optional(),
  viewId: z.string(), readAt: z.string(), requiredSelect: baseViewSource.shape.requiredSelect,
})
type Chunk = z.infer<typeof chunkSchema>

const sourceIssue = z.object({
  sourceId: z.string(), viewId: z.string(), offset: z.number().int().nonnegative(), at: z.string(), code: z.string(),
  message: z.string(), mismatches: z.number().int().nonnegative().optional(), retryAfterMs: z.number().nonnegative().optional(),
})
export type SourceReadIssue = z.infer<typeof sourceIssue>

class SourceError extends Error {
  constructor(readonly code: string, message: string, readonly mismatches?: number) { super(message) }
}

const exec = promisify(execFile)
type RunLark = (args: string[], cwd: string, signal: AbortSignal) => Promise<string>
async function runLark(args: string[], cwd: string, signal: AbortSignal) {
  const configured = process.env.AIWS_OFFICE_LARK_CLI
  if (configured && !isAbsolute(configured)) throw new SourceError('CLI_UNAVAILABLE', '飞书读取入口必须使用绝对路径。')
  const installed = join(homedir(), '.local', 'bin', 'lark-cli')
  const executable = configured || await access(installed, constants.X_OK).then(() => installed, () => 'lark-cli')
  try {
    const { stdout } = await exec(executable, args, { cwd, signal, timeout: 30_000, maxBuffer: 1024 * 1024 })
    return stdout
  } catch (error) {
    signal.throwIfAborted()
    const failure = error as Error & { code?: string; stdout?: string; stderr?: string }
    if (failure.code === 'ENOENT') throw new SourceError('CLI_UNAVAILABLE', '当前执行环境无法使用 lark-cli。')
    throw responseError([failure.stdout, failure.stderr].join('\n'))
  }
}

function responseError(value: string) {
  if (/\b99991400\b|\b429\b|request trigger frequency limit|too many requests/iu.test(value)) {
    return new SourceError('RATE_LIMIT', '飞书读取触发限流。')
  }
  return new SourceError('READ_FAILED', '飞书读取失败，未获得可核验的批次。')
}

function parseJson(value: Buffer | string): unknown {
  return JSON.parse(value.toString().replace(/^\uFEFF/u, ''))
}

function recordIds(bytes: Buffer, names?: string[], requiredName?: string, requiredOption?: string) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const lines = text.split(/\r?\n/u)
  if (lines.at(-1) === '') lines.pop()
  const ids = new Set<string>()
  let mismatches = 0
  for (const line of lines) {
    const record = z.record(z.string(), z.unknown()).parse(parseJson(line))
    const id = z.string().regex(/^rec[A-Za-z0-9]+$/u).parse(record.record_id)
    if (ids.has(id) || (names && (Object.keys(record).length !== names.length + 1 || names.some(name => !Object.hasOwn(record, name))))) {
      throw new Error('记录重复或字段范围变化。')
    }
    ids.add(id)
    if (requiredName && (!Array.isArray(record[requiredName]) || !record[requiredName].includes(requiredOption))) mismatches++
  }
  return { ids, mismatches }
}

function relativeChunk(directory: string, cwd: string, chunk: Chunk) {
  const { sourceHash: _hash, ...summary } = chunk
  return { ...summary, offset: Number(basename(directory)), records: relative(cwd, join(directory, 'records.ndjson')),
    manifest: relative(cwd, join(directory, 'records.manifest.json')) }
}

/** One request at a time for this desktop's existing lark-cli user identity. */
export class OfficeBaseViews {
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly run: RunLark = runLark, private readonly backoff = [1000, 3000]) {}

  read(cwd: string, source: BaseViewSource, signal: AbortSignal) {
    const pending = this.queue.then(() => this.readPage(cwd, baseViewSource.parse(source), signal))
    this.queue = pending.catch(() => undefined)
    return pending
  }

  async preview(cwd: string, source: BaseViewSource, offset: number, start: number, limit: number) {
    const root = join(cwd, 'sources', source.id)
    const directory = join(root, String(offset))
    const chunk = chunkSchema.parse(parseJson(await readRegularFile(join(directory, 'verified.json'), root)))
    const bytes = await readRegularFile(join(directory, 'records.ndjson'), root)
    if (chunk.sourceHash !== sha256(JSON.stringify(baseViewSource.parse(source))) || chunk.sha256 !== sha256(bytes)) {
      throw new Error('来源批次无法通过版本或内容哈希核验。')
    }
    if (start > chunk.count) throw new Error('起始记录超出该批已核覆盖范围。')
    const rows = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split(/\r?\n/u).slice(start, Math.min(start + limit, chunk.count))
      .map(line => parseJson(line))
    if (Buffer.byteLength(JSON.stringify(rows)) > 96_000) throw new Error('数据预览过长，请减少单次读取行数。')
    const next = start + rows.length
    return { rows, count: chunk.count, start, next: next < chunk.count ? next : null, revision: chunk.revision, sha256: chunk.sha256 }
  }

  private async saved(cwd: string, source: BaseViewSource) {
    const root = join(cwd, 'sources', source.id)
    const sourceHash = sha256(JSON.stringify(source))
    const allIds = new Set<string>()
    let revision: number | undefined
    let offset = 0
    while (true) {
      const directory = join(root, String(offset))
      let recorded
      try { recorded = await readRegularFile(join(directory, 'verified.json'), root) }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') break; throw error }
      const chunk = chunkSchema.parse(parseJson(recorded))
      const bytes = await readRegularFile(join(directory, 'records.ndjson'), root)
      const manifest = await readRegularFile(join(directory, 'records.manifest.json'), root)
      const { ids } = recordIds(bytes)
      if (chunk.sourceHash !== sourceHash || chunk.viewId !== source.viewId || (revision !== undefined && chunk.revision !== revision)
        || sha256(bytes) !== chunk.sha256 || sha256(manifest) !== chunk.manifestSha256 || ids.size !== chunk.count
        || [...ids].some(id => allIds.has(id)) || (chunk.nextOffset !== undefined && (!ids.size || chunk.nextOffset !== offset + ids.size))) {
        throw new Error('已保存的来源批次或其范围发生变化。')
      }
      revision = chunk.revision
      for (const id of ids) allIds.add(id)
      if (chunk.nextOffset === undefined) return { root, sourceHash, allIds, revision, offset, final: relativeChunk(directory, cwd, chunk) }
      offset = chunk.nextOffset
    }
    return { root, sourceHash, allIds, revision, offset }
  }

  async completed(cwd: string, source: BaseViewSource) {
    return Boolean((await this.saved(cwd, baseViewSource.parse(source))).final)
  }

  async diagnostics(cwd: string, source: BaseViewSource) {
    const saved = await this.saved(cwd, baseViewSource.parse(source))
    const folder = join(saved.root, 'events')
    const names = await readdir(folder).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const history = (await Promise.all(names.filter(name => /^[a-f0-9-]{36}\.json$/u.test(name))
      .map(async name => sourceIssue.parse(parseJson(await readRegularFile(join(folder, name), saved.root))))))
      .filter(issue => issue.sourceId === source.id && issue.viewId === source.viewId)
      .sort((left, right) => left.at.localeCompare(right.at))
    return { history, blocker: saved.final ? undefined : history.findLast(issue => issue.offset === saved.offset) }
  }

  private async readPage(cwd: string, source: BaseViewSource, signal: AbortSignal) {
    signal.throwIfAborted()
    const { root, sourceHash, allIds, revision, offset, final } = await this.saved(cwd, source)
    if (final) return { state: 'complete', sourceId: source.id, viewId: source.viewId,
      recordsCount: allIds.size, path: relative(cwd, root), chunk: final }
    await mkdir(root, { recursive: true, mode: 0o700 })
    if (await realpath(root) !== root) throw new Error('来源工作目录不可信。')

    let retries = 0
    for (;;) {
      signal.throwIfAborted()
      const stage = await mkdtemp(join(cwd, '.base-read-'))
      try {
        const stdout = await this.run([
          'base', '+record-list', '--as', 'user', '--base-token', source.baseToken,
          '--table-id', source.tableId, '--view-id', source.viewId,
          ...source.fieldIds.flatMap(id => ['--field-id', id]),
          '--offset', String(offset), '--limit', String(source.pageSize ?? 100),
          '--format', 'ndjson', '--output', './records.ndjson',
        ], stage, signal)
        signal.throwIfAborted()
        const envelope = parseJson(stdout)
        if (envelope && typeof envelope === 'object' && 'ok' in envelope && envelope.ok !== true) {
          throw responseError(stdout)
        }
        const summary = summarySchema.parse(envelope && typeof envelope === 'object' && 'data' in envelope ? envelope.data : envelope)
        const bytes = await readRegularFile(join(stage, 'records.ndjson'), stage)
        const manifestBytes = await readRegularFile(join(stage, 'records.manifest.json'), stage)
        const manifest = manifestSchema.parse(parseJson(manifestBytes))
        const context = manifest.query_context
        if (manifest.base_token !== source.baseToken || manifest.table_id !== source.tableId
          || context.record_scope !== 'view_filtered_records' || context.field_scope !== 'selected_fields'
          || (context.view_id !== undefined && context.view_id !== source.viewId)) {
          throw new SourceError('SOURCE_MISMATCH', '回执范围与计划登记的视图或字段范围不符。')
        }
        if (revision !== undefined && manifest.rev !== revision) {
          throw new SourceError('SOURCE_CHANGED', '分页期间飞书记录修订变化。保留本次批次，请在同一步的新尝试中从首批重新获取。')
        }
        const columns = Object.entries(manifest.columns).filter(([name]) => name !== 'record_id')
        const limit = source.pageSize ?? 100
        if ((manifest.offset ?? 0) !== offset || manifest.requested_limit !== limit || manifest.truncated
          || manifest.record_file !== join(stage, 'records.ndjson') || manifest.manifest_file !== join(stage, 'records.manifest.json')
          || Object.keys(summary).some(key => manifest[key as keyof typeof summary] !== summary[key as keyof typeof summary])
          || manifest.record_file_size_bytes !== bytes.byteLength || manifest.records_count > limit
          || manifest.ignored_fields?.length || manifest.record_not_found?.length
          || columns.length !== source.fieldIds.length || source.fieldIds.some(id => columns.filter(([, field]) => field.field_id === id).length !== 1)
          || (manifest.has_more ? !manifest.records_count || manifest.next_offset !== offset + manifest.records_count : manifest.next_offset !== undefined)) {
          throw new SourceError('INCOMPLETE_PAGE', '来源批次的回执与文件、字段或分页信息不符。')
        }
        const required = source.requiredSelect && columns.find(([, field]) => field.field_id === source.requiredSelect!.fieldId)
        if (required && required[1].field_type !== 'select') throw new SourceError('SOURCE_MISMATCH', '必查状态字段不再是选择字段。')
        const { ids, mismatches } = recordIds(bytes, columns.map(([name]) => name), required?.[0], source.requiredSelect?.option)
        if (ids.size !== manifest.records_count || [...ids].some(id => allIds.has(id))) {
          throw new SourceError('INCOMPLETE_PAGE', '来源批次行数不符或与已保存批次有重复记录。')
        }
        if (mismatches) throw new SourceError('COVERAGE_MISMATCH', '视图含有不符合任务状态条件的记录，不能据此提供完整结论。', mismatches)
        const directory = join(root, String(offset))
        const chunk = { sourceHash, revision: manifest.rev, count: ids.size, sha256: sha256(bytes),
          viewId: source.viewId, readAt: new Date().toISOString(), requiredSelect: source.requiredSelect,
          manifestSha256: sha256(manifestBytes), nextOffset: manifest.next_offset }
        await pinFile(join(stage, 'verified.json'), Buffer.from(JSON.stringify(chunk)))
        await rename(stage, directory)
        return { state: chunk.nextOffset === undefined ? 'complete' : 'reading', sourceId: source.id,
          viewId: source.viewId, recordsCount: allIds.size + ids.size, path: relative(cwd, root),
          chunk: relativeChunk(directory, cwd, chunk) }
      } catch (error) {
        signal.throwIfAborted()
        const failure = error instanceof SourceError ? error : new SourceError('INVALID_RESPONSE', '来源批次缺少可核验的读取回执或文件。')
        const wait = failure.code === 'RATE_LIMIT' ? this.backoff[retries] : undefined
        await pinFile(join(root, 'events', randomUUID() + '.json'), Buffer.from(JSON.stringify({
          sourceId: source.id, viewId: source.viewId, offset, at: new Date().toISOString(), code: failure.code,
          message: failure.message, mismatches: failure.mismatches, retryAfterMs: wait,
        })))
        if (wait === undefined) return { state: 'blocked', sourceId: source.id, viewId: source.viewId,
          recordsCount: allIds.size, path: relative(cwd, root), nextOffset: offset,
          code: failure.code, reason: failure.message, mismatches: failure.mismatches }
        retries++
        await delay(wait, undefined, { signal })
      } finally {
        await rm(stage, { recursive: true, force: true })
      }
    }
  }
}
