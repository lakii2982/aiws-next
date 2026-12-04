import type { AttachmentStore, FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, open, realpath, unlink, writeFile } from 'node:fs/promises'
import { basename, extname, isAbsolute, join } from 'node:path'
import { ensureJobDirectory, workPath } from './aiws.ts'

const maxBytes = 32 * 1024 * 1024
const maxInputs = 8
const extensions = new Set(['.csv', '.docx', '.gif', '.jpeg', '.jpg', '.json', '.md', '.pdf', '.png', '.pptx', '.txt', '.webp', '.xlsx'])
const imageExtensions = {'image/png':'.png', 'image/jpeg':'.jpg', 'image/webp':'.webp', 'image/gif':'.gif'} as const
const openFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

export type InputAttachment = {type:'file'; attachment:FileAttachmentRef} | {type:'image'; attachment:ImageAttachmentRef}
type Candidate = {type:'path'; path:string} | InputAttachment

/** DSH serializes selected file references as @path or @"path with spaces". */
function mentionedPaths(text: string) {
  const paths = Array.from(text.matchAll(/(?:^|\s)@(?:"(\/[^"\r\n]*)"(?=\s|$)|(\/[^\s"]+))/gu), match => match[1] ?? match[2]!)
  return [...new Set(paths)]
}

function validPath(path: string) {
  return isAbsolute(path) && !/[\\\u0000-\u001f\u007f-\u009f]/u.test(path)
    && path.slice(1).split('/').every(part => part && part !== '.' && part !== '..')
}

function sameFile(a: Awaited<ReturnType<typeof lstat>>, b: Awaited<ReturnType<typeof lstat>>) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
}

async function readLocalFile(path: string) {
  if (!validPath(path)) throw new Error('需要完整绝对文件路径，路径不能包含遍历片段')
  const before = await lstat(path)
  // realpath detects links in any ancestor. O_NOFOLLOW protects the final component during open.
  if (!before.isFile() || before.nlink !== 1 || await realpath(path) !== path) {
    throw new Error('只接受普通文件，路径不能经过链接')
  }
  if (before.size > maxBytes) throw new Error('单个材料不能超过 32 MB')
  const file = await open(path, openFlags)
  try {
    const opened = await file.stat()
    if (!opened.isFile() || opened.nlink !== 1 || !sameFile(before, opened) || await realpath(path) !== path) {
      throw new Error('源文件已变化，请重新提供')
    }
    const bytes = Buffer.alloc(opened.size)
    let offset = 0
    while (offset < bytes.length) {
      const {bytesRead} = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== bytes.length || !sameFile(opened, await file.stat())) throw new Error('源文件已变化，请重新提供')
    return bytes
  } finally {
    await file.close()
  }
}

async function readAttachment(candidate: InputAttachment, store: AttachmentStore | undefined, signal: AbortSignal) {
  if (!store) throw new Error('当前 DSH 会话的附件服务不可用')
  const {attachment} = candidate
  if (!Number.isSafeInteger(attachment.bytes) || attachment.bytes < 0 || attachment.bytes > maxBytes) {
    throw new Error('单个材料不能超过 32 MB')
  }
  if (candidate.type === 'image') {
    const {data} = await store.readImage(candidate.attachment, signal)
    if (data.length !== attachment.bytes) throw new Error('图片附件版本无法核验')
    return Buffer.from(data)
  }
  const bytes = Buffer.alloc(attachment.bytes)
  let offset = 0
  for await (const chunk of store.readFileStream(candidate.attachment, signal)) {
    if (offset + chunk.length > bytes.length) throw new Error('附件长度与入库记录不符')
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  if (offset !== bytes.length || createHash('sha256').update(bytes).digest('hex') !== attachment.attachmentId) {
    throw new Error('附件版本无法核验')
  }
  return bytes
}

async function saveInput(dir: string, name: string, data: Buffer, assertCurrent: () => void) {
  const sha256 = createHash('sha256').update(data).digest('hex')
  const savedName = '会话输入-' + sha256.slice(0, 16) + '-' + name
  const destination = join(dir, savedName)
  const temp = join(dir, '.input-' + randomUUID())
  await writeFile(temp, data, {flag:'wx', mode:0o600})
  let reused = false
  try {
    try {
      assertCurrent()
      await link(temp, destination)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const prior = await open(destination, openFlags)
      try {
        const info = await prior.stat()
        if (!info.isFile() || info.size !== data.length || !(await prior.readFile()).equals(data)) {
          throw new Error('任务中的同名输入副本已被修改')
        }
      } finally {
        await prior.close()
      }
      reused = true
    }
  } finally {
    await unlink(temp)
  }
  return {status:'imported' as const, name, ref:'过程材料/' + savedName, sha256, bytes:data.length, reused}
}

/** Snapshot only paths and admitted attachments recorded in the current human message. */
export async function importSessionInputs(
  jobDir: string, text: string, attachments: readonly InputAttachment[], store: AttachmentStore | undefined,
  signal: AbortSignal, assertCurrent: () => void,
) {
  const candidates: Candidate[] = [...attachments, ...mentionedPaths(text).map(path => ({type:'path' as const, path}))]
  const files = []
  let dir: string | undefined
  for (const candidate of candidates.slice(0, maxInputs)) {
    assertCurrent()
    const name = candidate.type === 'path' ? basename(candidate.path) : candidate.attachment.name
      ?? (candidate.type === 'image' ? '附件图片' + imageExtensions[candidate.attachment.mediaType] : '')
    try {
      if (!name || name.startsWith('.') || /[\\/\u0000-\u001f\u007f-\u009f]/u.test(name)
        || Buffer.byteLength(name) > 210 || !extensions.has(extname(name).toLowerCase())) {
        throw new Error('文件名或格式不支持导入，请提供常用文档、表格、图片或文本文件')
      }
      const data = candidate.type === 'path' ? await readLocalFile(candidate.path) : await readAttachment(candidate, store, signal)
      assertCurrent()
      dir ??= await workPath(await ensureJobDirectory(jobDir), '过程材料', true)
      files.push(await saveInput(dir, name, data, assertCurrent))
    } catch (error) {
      assertCurrent()
      const code = (error as NodeJS.ErrnoException).code
      const reason = code === 'ENOENT' ? '文件已找不到，请核对路径或重新上传'
        : code ? '文件无法安全读取或登记，请核对路径、权限或重新上传'
        : error instanceof Error ? error.message : '文件无法导入'
      files.push({status:'unavailable' as const, name, reason})
    }
  }
  return {status: candidates.length ? 'checked' : 'needs_inputs', files, omitted: Math.max(0, candidates.length - maxInputs)}
}
