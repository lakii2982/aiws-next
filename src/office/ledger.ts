import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import lockfile from 'proper-lockfile'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SettingState } from './bridge.ts'
import type { OfficeMaterial } from './engine.ts'
import { sha256 } from './files.ts'

export type AttachmentPart = { type: 'file'; attachment: FileAttachmentRef } | { type: 'image'; attachment: ImageAttachmentRef }
export interface OfficeAnswer { id: string; question: string; values: string[] }
export interface HumanMessage { id: string; text: string; attachments: AttachmentPart[]; answers?: OfficeAnswer[] }
export interface PendingIntake {
  message: HumanMessage
  requestId: string
  planOnly: boolean
  projects: { id: string; name: string }[]
  materials: OfficeMaterial[]
  projectOffset?: number
  selectedProject?: string
}
interface SessionState {
  messages: HumanMessage[]
  pending?: PendingIntake
  requests: Record<string, { jid: string; projectId: string }>
}
const initialSession = (): SessionState => ({ messages: [], requests: {} })
const initialSettings = (): SettingState => ({ enabled: [], checks: {} })

export class OfficeLedger {
  constructor(readonly root: string) {}

  private async read<T>(name: string, initial: () => T): Promise<T> {
    try { return JSON.parse(await readFile(join(this.root, name), 'utf8')) as T }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return initial()
      throw error
    }
  }

  private async update<T>(name: string, initial: () => T, change: (state: T) => void) {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const target = join(this.root, name)
    const release = await lockfile.lock(target, { realpath: false, retries: { retries: 18, minTimeout: 20, maxTimeout: 240 } })
    try {
      const state = await this.read(name, initial)
      change(state)
      const temp = target + '.' + randomUUID()
      await writeFile(temp, JSON.stringify(state), { mode: 0o600, flag: 'wx' })
      await rename(temp, target)
    } finally { await release() }
  }

  session(id: string) { return this.read('session-' + sha256(id) + '.json', initialSession) }
  editSession(id: string, change: (state: SessionState) => void) {
    return this.update('session-' + sha256(id) + '.json', initialSession, change)
  }
  settings() { return this.read('agents.json', initialSettings) }
  editSettings(change: (state: SettingState) => void) { return this.update('agents.json', initialSettings, change) }
}
