import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** Data held here is an execution ledger. AI Workspace remains the owner of files and business task state. */
export interface WorkGraphLedger<T> {
  schema: 1
  graphs: Record<string, T>
  agents: Record<string, WorkAgent>
  /** Conversation intake stays local to the controller and survives a desktop restart. */
  intake?: Record<string, unknown>
  sessions?: Record<string, {jid: string; projectId: string; messageId?: string; inputMessageId?: string}>
}

export interface WorkAgent {
  id: string
  name: string
  protocol: string
  available: boolean
  enabled: boolean
  updatedAt: string
}

/** A small, atomically replaced local ledger for restart recovery. */
export interface GraphStorage<T> {
  snapshot(): Readonly<WorkGraphLedger<T>>
  update<R>(operation: (value: WorkGraphLedger<T>) => R): R
}

/** Atomically stores desktop preferences and reads the pre-Core ledger during migration. */
export class WorkGraphStore<T> implements GraphStorage<T> {
  constructor(private readonly file: string, private readonly initial?: () => WorkGraphLedger<T>) {
    this.read()
  }

  snapshot(): Readonly<WorkGraphLedger<T>> { return structuredClone(this.read()) }

  /** Runs read-modify-write under a short cross-process lock. */
  update<R>(operation: (value: WorkGraphLedger<T>) => R): R {
    return this.withLock(() => {
      const value = this.read()
      const result = operation(value)
      this.write(value)
      return result
    })
  }

  private write(value: WorkGraphLedger<T>): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const temporary = `${this.file}.${process.pid}.tmp`
    writeFileSync(temporary, JSON.stringify(value), { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, this.file)
  }

  private withLock<R>(operation: () => R): R {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const lock = `${this.file}.lock`
    const until = Date.now() + 3_000
    while (true) {
      try {
        const fd = openSync(lock, 'wx', 0o600)
        writeFileSync(fd, String(Date.now()))
        try { return operation() } finally { closeSync(fd); unlinkSync(lock) }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        // A process killed while holding the lock leaves a stale marker. It is safe to recover
        // only after a generous timeout, because all writes replace the complete JSON atomically.
        try { if (Date.now() - statSync(lock).mtimeMs > 15_000) unlinkSync(lock) } catch { /* another writer released it */ }
        if (Date.now() > until) throw new Error('工作图状态正被另一会话更新，请稍后重试')
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
      }
    }
  }

  private read(): WorkGraphLedger<T> {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as WorkGraphLedger<T>
      if (parsed.schema !== 1 || !parsed.graphs || !parsed.agents) throw new Error('invalid work graph ledger')
      return parsed
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.initial?.() ?? { schema: 1, graphs: {}, agents: {} }
      throw error
    }
  }
}
