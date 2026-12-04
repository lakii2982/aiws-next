import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, mkdir, open, realpath, unlink } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { CoreError, readScopedFile, within } from './core.ts'
import type { CoreOffice } from './core.ts'
import { sha256 } from './files.ts'
import type { OfficeMaterial } from './engine.ts'

export interface OfficeAttachmentRef {
  sessionId: string
  messageId: string
  attachmentId: string
}

export interface MaterialInput {
  id: string
  name: string
  source: OfficeMaterial['source']
  reference: string
  attachment?: OfficeAttachmentRef
  commit?: string
  expectedHash?: string
}

export interface ReceivedMaterial extends OfficeMaterial {
  origin?: OfficeAttachmentRef | { projectId: string; path: string; commit?: string }
}

export interface MaterialOptions {
  root: string
  core: Pick<CoreOffice, 'readProjectFile' | 'receiveSource'>
  attachments?: (reference: OfficeAttachmentRef) => Promise<Uint8Array | undefined>
  allowedRoots?: readonly string[]
}

const digestPattern = /^[a-f0-9]{64}$/
const errCode = (error: unknown): string | undefined =>
  error instanceof Error && 'code' in error ? String(error.code) : undefined

function materialFilename(name: string): string {
  const usable = name.split(/[/\\]/).at(-1)?.replace(/[\u0000-\u001f\u007f]/g, '').trim() ?? ''
  if (!usable || usable === '.' || usable === '..' || Buffer.byteLength(usable) > 230) return 'input'
  return usable
}

export class OfficeMaterials {
  private readonly root: string

  constructor(private readonly options: MaterialOptions) {
    if (!isAbsolute(options.root)) throw new CoreError('INVALID_SCOPE', 'Material storage needs an absolute directory')
    this.root = resolve(options.root)
  }

  async receive(input: MaterialInput, projectId?: string): Promise<ReceivedMaterial> {
    const { id, name, source, reference } = input
    const base = { id, name, source, reference: reference.trim() ? reference : name }
    if (!reference.trim() && !input.attachment) {
      return { ...base, status: 'mentioned', reason: '只收到材料名称', remedy: '选择对话附件或给出可读取的确切文件路径。' }
    }
    let origin: ReceivedMaterial['origin']
    try {
      let bytes: Uint8Array | undefined
      switch (source) {
        case 'attachment':
          origin = input.attachment
          if (origin?.sessionId && origin.messageId && origin.attachmentId) bytes = await this.options.attachments?.(origin)
          if (!bytes) throw new CoreError('NOT_FOUND', '宿主未返回此对话附件的实际内容。')
          break
        case 'path':
          bytes = await readScopedFile(reference, this.options.allowedRoots ?? [])
          break
        case 'project': {
          if (!projectId) return { ...base, status: 'unavailable', reason: '项目资料需按所选项目核实。', remedy: '选定项目后，重新核实同一引用。' }
          const file = await this.options.core.readProjectFile(projectId, reference, input.commit)
          origin = { projectId, path: file.path, ...(file.commit ? { commit: file.commit } : {}) }
          bytes = file.bytes
          break
        }
      }
      const version = sha256(bytes)
      if (input.expectedHash && version !== input.expectedHash) {
        throw new CoreError('CONFLICT', '取得的材料内容与期望版本不一致。')
      }
      const location = await this.pin(name, version, bytes)
      return { ...base, ...(origin ? { origin } : {}), status: 'available', version, location }
    } catch (error) {
      const code = errCode(error)
      const reason = error instanceof CoreError ? error.message : code === 'ENOENT' ? '文件或材料引用已失效。' : '读取或固定材料版本失败。'
      const remedy = source === 'attachment' ? '请重新选择或上传这份附件。' : source === 'project'
        ? '请确认项目中的确切资料路径和所需版本。' : '请给出可读取且在授权目录内的确切文件路径，或直接上传附件。'
      return { ...base, ...(origin ? { origin } : {}), status: 'unavailable', reason, remedy }
    }
  }

  async verify(material: OfficeMaterial): Promise<boolean> {
    try {
      await this.readPin(material)
      return true
    } catch { return false }
  }

  async fileInProject(jid: string, projectId: string, material: OfficeMaterial,
    replacement?: { expectedHash: string }): ReturnType<CoreOffice['receiveSource']> {
    const content = await this.readPin(material)
    return this.options.core.receiveSource(jid, projectId, materialFilename(material.name), content, material.reference, replacement)
  }

  private async directory(name: string, version: string): Promise<string> {
    const root = await realpath(this.root)
    const target = join(root, version, sha256(Buffer.from(name)))
    await mkdir(target, { recursive: true, mode: 0o700 })
    if (await realpath(target) !== target || !within(root, target)) {
      throw new CoreError('INVALID_SCOPE', 'The pinned material directory is outside the material store')
    }
    return target
  }

  private async pin(name: string, version: string, bytes: Uint8Array): Promise<string> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const directory = await this.directory(name, version)
    const path = join(directory, materialFilename(name))
    const temporary = join(directory, `.pending-${randomUUID()}`)
    try {
      const file = await open(temporary, 'wx', 0o400)
      try {
        await file.writeFile(bytes)
        await file.sync()
      } finally {
        await file.close()
      }
      try {
        await link(temporary, path)
        const folder = await open(directory, constants.O_RDONLY)
        try { await folder.sync() } finally { await folder.close() }
      } catch (error) {
        if (errCode(error) !== 'EEXIST') throw error
      }
    } finally {
      await unlink(temporary).catch(() => undefined)
    }
    if (await realpath(path) !== path || sha256(await readScopedFile(path, [directory])) !== version) {
      throw new CoreError('CONFLICT', 'The stored material does not match the received version')
    }
    return path
  }

  private async readPin(material: OfficeMaterial): Promise<Buffer> {
    if (material.status !== 'available' || !material.version || !digestPattern.test(material.version) || !material.location) {
      throw new CoreError('NOT_FOUND', 'Material has no readable pinned version')
    }
    const root = await realpath(this.root)
    const directory = join(root, material.version, sha256(Buffer.from(material.name)))
    const path = join(directory, materialFilename(material.name))
    if (material.location !== path || await realpath(path) !== path) {
      throw new CoreError('INVALID_SCOPE', 'The material location does not belong to the stored input version')
    }
    const bytes = await readScopedFile(path, [root])
    if (sha256(bytes) !== material.version) throw new CoreError('CONFLICT', 'The pinned material has changed')
    return bytes
  }
}
