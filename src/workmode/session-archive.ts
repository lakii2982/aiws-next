import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

const archiveArea = '本机文件归档'
const maxBytes = 32 * 1024 * 1024
export const archiveSelectionLimit = 20

type Directory = { path: string; device: bigint; inode: bigint }
type FileVersion = { name: string; size: bigint; device: bigint; inode: bigint; modified: bigint; changed: bigint; sha256: string }
type ArchiveContext = { jid: string; cwd: string; jobDir: string; workspaceRoot: string }
type Preview = {
  id: string
  context: ArchiveContext
  floor: number
  command: string
  source: Directory
  job: Directory | {path: string; parent: Directory}
  files: FileVersion[]
  operation?: ReturnType<typeof executePlan>
  finished?: boolean
}
type ArchiveEntry = {
  name: string
  sha256: string
  status: 'archived' | 'restored' | 'needs_recovery' | 'failed' | 'skipped'
  location?: string
  detail?: string
}
type ArchiveResult = {
  preview_id: string
  confirmation_message_id: string
  receipt: string
  receipt_verified: boolean
  checked_at: string
  detail?: string
  source: string
  status: 'archived' | 'partial' | 'failed'
  entries: ArchiveEntry[]
}

function isMissing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function explain(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

async function directory(path: string): Promise<Directory> {
  if (!isAbsolute(path)) throw new Error('请先选择本机目录')
  const info = await lstat(path, { bigint: true })
  if (!info.isDirectory()) throw new Error('源与目标目录必须是普通目录')
  const canonical = await realpath(path)
  const resolved = await lstat(canonical, { bigint: true })
  if (resolved.dev !== info.dev || resolved.ino !== info.ino) throw new Error('目录已改变，请重新核对')
  return {path: canonical, device: info.dev, inode: info.ino}
}

async function verifyDirectory(expected: Directory, input = expected.path) {
  const actual = await directory(input)
  if (actual.path !== expected.path || actual.device !== expected.device || actual.inode !== expected.inode) {
    throw new Error('目录已改变，请重新核对')
  }
}

async function missing(path: string) {
  try { await lstat(path); return false }
  catch (error) { if (isMissing(error)) return true; throw error }
}

function contains(root: string, path: string) {
  const child = relative(root, path)
  return child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child)
}

async function versionAt(path: string, name: string, links = 1n): Promise<FileVersion> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await file.stat({ bigint: true })
    if (!before.isFile() || before.nlink !== links || before.size > BigInt(maxBytes)) {
      throw new Error(name + ' 必须是 32 MB 以内的独立普通文件')
    }
    const bytes = Buffer.allocUnsafe(Number(before.size))
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw new Error(name + ' 在读取时发生变化')
      offset += bytesRead
    }
    const after = await file.stat({ bigint: true })
    const entry = await lstat(path, { bigint: true })
    if (before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs || before.size !== after.size ||
        entry.dev !== after.dev || entry.ino !== after.ino || entry.ctimeNs !== after.ctimeNs) {
      throw new Error(name + ' 在读取时发生变化')
    }
    return {name, size: before.size, device: before.dev, inode: before.ino,
      changed: before.ctimeNs, modified: before.mtimeNs, sha256: createHash('sha256').update(bytes).digest('hex')}
  } finally { await file.close() }
}

function verifyVersion(expected: FileVersion, actual: FileVersion, moved = false) {
  if (expected.device !== actual.device || expected.inode !== actual.inode || expected.modified !== actual.modified ||
      expected.size !== actual.size || expected.sha256 !== actual.sha256 || (!moved && expected.changed !== actual.changed)) {
    throw new Error(expected.name + ' 与预览版本不一致')
  }
}

async function saveJournal(path: string, value: object) {
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n')
  const handle = await open(path, 'wx', 0o600)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } finally { await handle.close() }
  const evidence = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await evidence.stat()
    if (!info.isFile() || info.size !== bytes.length || !(await evidence.readFile()).equals(bytes)) {
      throw new Error('归档日志读回校验失败，请检查归档目录')
    }
  } finally { await evidence.close() }
}

export function archiveConfirmation(events: readonly SessionEvent[], floor: number, command: string) {
  for (let index = events.length - 1; index >= floor; index--) {
    const event = events[index]
    if (event?.type !== 'user/message') continue
    const {source, content, id} = event.data
    // DSH stamps the owner RPC itself. Only this owner input is accepted as authorization.
    if (source.kind !== 'user' || !('rpcId' in source) || typeof source.rpcId !== 'string' || !source.rpcId ||
        'principal' in source || 'form' in source || typeof id !== 'string' || !id ||
        content.length !== 1 || content[0]?.type !== 'text' || content[0].text.trim() !== command) return undefined
    return id
  }
}

function fileSummary(file: FileVersion) {
  return {name: file.name, bytes: Number(file.size), sha256: file.sha256}
}

async function moveFile(plan: Preview, job: Directory, file: FileVersion, stage: Directory, destination: Directory, authorize: () => void): Promise<ArchiveEntry> {
  const original = join(plan.source.path, file.name)
  const temporary = join(stage.path, file.name)
  const target = join(destination.path, file.name)
  const summary = {name: file.name, sha256: file.sha256}
  let moved = false
  let published = false
  try {
    await verifyDirectory(plan.source, plan.context.cwd)
    await verifyDirectory(job, plan.context.jobDir)
    await verifyDirectory(stage)
    await verifyDirectory(destination)
    verifyVersion(file, await versionAt(original, file.name))
    if (!(await missing(temporary)) || !(await missing(target))) throw new Error('归档目标已经存在')
    authorize()
    // Rename into the private batch first: never unlink a changing entry in the selected directory.
    await rename(original, temporary)
    moved = true
    verifyVersion(file, await versionAt(temporary, file.name), true)
    await link(temporary, target)
    published = true
    verifyVersion(file, await versionAt(target, file.name, 2n), true)
    if (!(await missing(original))) throw new Error('原位置出现了新的项目')
    await unlink(temporary)
    verifyVersion(file, await versionAt(target, file.name), true)
    return {...summary, status: 'archived', location: target}
  } catch (error) {
    const detail = explain(error)
    if (!moved) return {...summary, status: 'failed', detail}
    if (!published) {
      try {
        await verifyDirectory(plan.source, plan.context.cwd)
        await verifyDirectory(stage)
        if (!(await lstat(temporary)).isFile()) throw new Error('暂存项目需人工核对')
        const staged = await versionAt(temporary, file.name)
        await link(temporary, original)
        verifyVersion(staged, await versionAt(original, file.name, 2n), true)
        await unlink(temporary)
        return {...summary, status: 'restored', detail, location: original}
      } catch { /* preserve any staged data when a no-overwrite restore fails */ }
    }
    const location = await missing(temporary).catch(() => false) ? target : temporary
    return {...summary, status: 'needs_recovery', detail, location}
  }
}

async function archiveParent(jobPath: string, source: Directory, create: boolean) {
  const parent = join(jobPath, archiveArea)
  if (create) await mkdir(parent, {mode: 0o700}).catch(error => { if (error.code !== 'EEXIST') throw error })
  if (create || !(await missing(parent))) {
    const dir = await directory(parent)
    if (dir.path !== parent || dir.device !== source.device) {
      throw new Error('归档要求源目录和任务归档目录处于同一文件系统')
    }
  }
  return parent
}

async function executePlan(plan: Preview, confirmationId: string, authorize: () => void): Promise<ArchiveResult> {
  const batch = join(plan.job.path, archiveArea, plan.id)
  let job: Directory
  try {
    if ('parent' in plan.job) {
      const parentPath = dirname(plan.context.jobDir)
      await verifyDirectory(plan.source, plan.context.cwd)
      await verifyDirectory(plan.job.parent, parentPath)
      authorize()
      // A previously absent directory must be created by this confirmed operation.
      await mkdir(plan.job.path, {mode: 0o700})
      await verifyDirectory(plan.job.parent, parentPath)
      job = await directory(plan.context.jobDir)
      if (job.path !== plan.job.path || job.device !== plan.source.device) throw new Error('归档目标目录已改变，请重新预览')
    } else {
      job = plan.job
      await verifyDirectory(job, plan.context.jobDir)
    }
    authorize()
    await archiveParent(job.path, plan.source, true)
    // A durable, exclusive batch claim guards against redoing or overwriting a started operation.
    await mkdir(batch, {mode: 0o700})
  } catch (error) {
    return {preview_id: plan.id, confirmation_message_id: confirmationId, receipt: '', receipt_verified: false,
      checked_at: new Date().toISOString(), source: plan.source.path, status: 'failed', detail: explain(error),
      entries: plan.files.map(file => ({name: file.name, sha256: file.sha256, status: 'skipped'}))}
  }
  const receipt = join(batch, '回执.json')
  const entries: ArchiveEntry[] = []
  let checkingFile: FileVersion | undefined
  try {
    await verifyDirectory(plan.source, plan.context.cwd)
    const destination = join(batch, '文件')
    await mkdir(destination, {mode: 0o700})
    const destinationDirectory = await directory(destination)
    const stageDirectory = await directory(await mkdtemp(join(batch, '.暂存-')))
    if (destinationDirectory.device !== plan.source.device || stageDirectory.device !== plan.source.device) {
      throw new Error('归档目标和暂存目录必须与源处于同一文件系统')
    }
    await saveJournal(join(batch, '执行清单.json'), {
      preview_id: plan.id, confirmation_message_id: confirmationId, source: plan.source.path,
      destination, staging: stageDirectory.path, entries: plan.files.map(fileSummary),
    })
    // Recheck the full selection before making any changes to the source directory.
    for (const file of plan.files) {
      checkingFile = file
      verifyVersion(file, await versionAt(join(plan.source.path, file.name), file.name))
      if (!(await missing(join(destination, file.name)))) throw new Error(file.name + ' 的归档目标已经存在')
    }
    checkingFile = undefined
    for (const file of plan.files) {
      const result = await moveFile(plan, job, file, stageDirectory, destinationDirectory, authorize)
      entries.push(result)
      if (result.status !== 'archived') break
    }
  } catch (error) {
    const failed = checkingFile ?? plan.files[0]!
    for (const file of plan.files) {
      entries.push(file === failed
        ? {name: file.name, sha256: file.sha256, status: 'failed', detail: explain(error)}
        : {name: file.name, sha256: file.sha256, status: 'skipped'})
    }
  }
  for (const file of plan.files.slice(entries.length)) entries.push({name: file.name, sha256: file.sha256, status: 'skipped'})
  const archivedCount = entries.filter(entry => entry.status === 'archived').length
  const result: ArchiveResult = {
    preview_id: plan.id, confirmation_message_id: confirmationId, receipt, receipt_verified: true,
    checked_at: new Date().toISOString(), source: plan.source.path,
    status: archivedCount === entries.length ? 'archived' : archivedCount ? 'partial' : 'failed', entries,
  }
  try { await saveJournal(receipt, result) }
  catch (error) { return {...result, receipt_verified: false, detail: explain(error)} }
  return result
}

/** Only the Host can construct this with a confirmation from the current DSH session log. */
export class SessionArchive {
  private plan?: Preview
  private preparing = false

  async preview(context: ArchiveContext, names: string[], floor: () => number) {
    if (this.preparing || (this.plan?.operation && !this.plan.finished)) throw new Error('已有归档正在处理')
    this.plan = undefined
    this.preparing = true
    try {
      const distinct = new Set(names)
      if (distinct.size !== names.length || !names.length || names.length > archiveSelectionLimit ||
          names.some(name => !name || name.startsWith('.') || /[\\/\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(name))) {
        throw new Error('逐项指定不重复的可见顶层文件名')
      }
      const source = await directory(context.cwd)
      const workspace = await realpath(context.workspaceRoot)
      if (contains(workspace, source.path)) throw new Error('请在已选的项目外目录归档文件')
      const job = await directory(context.jobDir).catch(async error => {
        if (!isMissing(error)) throw error
        const parent = await directory(dirname(context.jobDir))
        return {path: join(parent.path, basename(context.jobDir)), parent}
      })
      if (job.path === workspace || !contains(workspace, job.path)) throw new Error('归档目标不在当前任务工作区内')
      if (('parent' in job ? job.parent.device : job.device) !== source.device) throw new Error('归档要求源目录和任务归档目录处于同一文件系统')
      const entries = new Set(await readdir(source.path))
      const files: FileVersion[] = []
      for (const name of names) {
        if (!entries.has(name)) throw new Error('所选目录中找不到文件：' + name)
        files.push(await versionAt(join(source.path, name), name))
      }
      await verifyDirectory(source, context.cwd)
      const id = randomBytes(12).toString('hex')
      const command = '确认归档 ' + id
      const parent = await archiveParent(job.path, source, false)
      if (!(await missing(join(parent, id)))) throw new Error('预览目标已经存在，请重新预览')
      this.plan = {id, context, floor: floor(), command, source, job, files}
      return {status: 'awaiting_confirmation', preview_id: id, jid: context.jid, source: source.path,
        destination: join(job.path, archiveArea, id, '文件'), files: files.map(fileSummary), confirmation: command}
    } finally { this.preparing = false }
  }

  execute(context: ArchiveContext, id: string, confirm: (floor: number, command: string) => string | undefined) {
    const plan = this.plan
    if (!plan || plan.id !== id || plan.context.jid !== context.jid || plan.context.cwd !== context.cwd ||
        plan.context.jobDir !== context.jobDir || plan.context.workspaceRoot !== context.workspaceRoot) {
      return {status: 'needs_preview', next: '请在当前任务和已选目录重新生成预览'}
    }
    if (plan.operation) return plan.operation
    const confirmationId = confirm(plan.floor, plan.command)
    if (!confirmationId) return {status: 'needs_user_confirmation', confirmation: plan.command}
    const authorize = () => {
      if (confirm(plan.floor, plan.command) !== confirmationId) throw new Error('归档确认已发生变化')
    }
    plan.operation = executePlan(plan, confirmationId, authorize).finally(() => { plan.finished = true })
    return plan.operation
  }
}
