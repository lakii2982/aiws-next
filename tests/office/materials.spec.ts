import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import { afterEach, expect, it, vi } from 'vitest'
import { sha256 } from '../../src/office/files.ts'
import { OfficeMaterials } from '../../src/office/materials.ts'
import { OfficeHost } from '../../src/office/host.ts'
import { Config } from '../../src/office/plugin.ts'

const roots: string[] = []
async function fixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'next-material-'))
  roots.push(root)
  return root
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

const original = Buffer.from([0, 1, 0xf8, 0xff])
const other = Buffer.from([0, 2, 0xf8, 0xff])
const core = {
  async readProjectFile(projectId: string, path: string, commit?: string) {
    const bytes = projectId === 'PRJ-0001' ? original : other
    return { projectId, path, commit, bytes, hash: sha256(bytes) }
  },
  async receiveSource(_jid: string, _projectId: string, path: string, bytes: Uint8Array) {
    return { path, hash: sha256(bytes), revision: 2 }
  },
}

it('pins Desktop file receipts by their SHA-256 before project selection and rejects changed bytes', async () => {
  let payload = original
  const store = { async *readFileStream() { yield payload } }
  const root = await fixture()
  const config = Config({ workspaceRoot: root, launcher: '/removed-core', bridgeServer: '/removed-bridge' })
  const host = await OfficeHost.create({ get: () => store } as unknown as Context, config)
  const session = { id: 'desktop-paste' } as Agent
  const attachmentId = 'sha256:' + sha256(original)
  try {
    vi.spyOn(host.core, 'session').mockResolvedValue(undefined)
    vi.spyOn(host.core, 'projects').mockResolvedValue([{ id: 'PRJ-0001', name: '测试' }])
    await host.record(session, { id: 'paste', source: { kind: 'user' }, content: [
      { type: 'file', attachment: { attachmentId, bytes: original.length, name: 'sample materials.zip' } },
    ] } as unknown as UserMessage)
    const open = host.controllerTools(session).find(tool => tool.name === 'work_open')!
    await open.execute({}, new AbortController().signal)
    const [pinned] = (await host.ledger.session(session.id)).pending!.materials
    expect(pinned).toMatchObject({ source: 'attachment', reference: attachmentId, version: sha256(original), status: 'available' })
    expect(await readFile(pinned!.location!)).toEqual(original)
    payload = other
    const result = await host.materials.receive({ ...pinned!, attachment: { messageId: 'paste', sessionId: session.id, attachmentId } })
    expect(result.status).toBe('unavailable')
  } finally { host.dispose() }
})

it('stays with the original session and message when pinning a conversation attachment before project selection', async () => {
  const root = await fixture()
  const reference = { sessionId: 'origin', messageId: 'user-message', attachmentId: 'upload' }
  let payload: Uint8Array | undefined = original
  const materials = new OfficeMaterials({ root, core,
    attachments: async ref => ref.sessionId === reference.sessionId && ref.messageId === reference.messageId ? payload : undefined })
  const input = { id: 'att', name: 'original.xlsx', source: 'attachment' as const, reference: 'file-entry' }
  expect(await materials.receive(input)).toMatchObject({ status: 'unavailable' })
  expect(await materials.receive({ ...input, attachment: { ...reference, messageId: 'wrong-message' } })).toMatchObject({ status: 'unavailable' })
  const pinned = await materials.receive({ ...input, attachment: reference })
  expect(pinned).toMatchObject({ status: 'available', origin: reference, version: sha256(original) })
  payload = undefined
  expect(await materials.verify(pinned)).toBe(true)
  expect(await readFile(pinned.location!)).toEqual(original)
  expect(await materials.fileInProject('JOB-0001', 'PRJ-0001', pinned)).toMatchObject({ hash: sha256(original) })
})

it('checks real local path authority and keeps an independently readable version when the source changes', async () => {
  const root = await fixture()
  const allowed = join(root, 'allowed')
  const path = join(allowed, 'source.xlsx')
  const outside = join(root, 'outside.xlsx')
  const escape = join(allowed, 'escape.xlsx')
  await mkdir(allowed)
  await Promise.all([writeFile(path, original), writeFile(outside, other)])
  await symlink(outside, escape)
  const materials = new OfficeMaterials({ root: join(root, 'materials'), core, allowedRoots: [allowed] })
  const input = { id: 'p', name: 'source.xlsx', source: 'path' as const, reference: path }
  expect(await materials.receive({ ...input, reference: '' })).toMatchObject({ status: 'mentioned', reference: input.name })
  expect(await materials.receive({ ...input, reference: 'source.xlsx' })).toMatchObject({ status: 'unavailable' })
  expect(await materials.receive({ ...input, reference: escape })).toMatchObject({ status: 'unavailable' })
  const first = await materials.receive(input)
  expect(first).toMatchObject({ status: 'available', version: sha256(original) })
  await writeFile(path, other)
  const second = await materials.receive(input)
  expect(second).toMatchObject({ status: 'available', version: sha256(other) })
  expect(first.location).not.toEqual(second.location)
  expect(await materials.verify(first)).toBe(true)
  expect(await materials.verify({ ...first, location: path })).toBe(false)
  await chmod(first.location!, 0o600)
  await writeFile(first.location!, other)
  expect(await materials.verify(first)).toBe(false)
  expect(await materials.verify(second)).toBe(true)
})

it('resolves equal project paths only after selecting a project', async () => {
  const materials = new OfficeMaterials({ root: await fixture(), core })
  const input = { id: 'project-file', name: 'shared.xlsx', source: 'project' as const, reference: '资料/shared.xlsx' }
  expect(await materials.receive(input)).toMatchObject({ status: 'unavailable' })
  expect(await materials.receive(input, 'PRJ-0002')).toMatchObject({ status: 'available', version: sha256(other), origin: { projectId: 'PRJ-0002' } })
  expect(await materials.receive({ ...input, expectedHash: sha256(original) }, 'PRJ-0002')).toMatchObject({ status: 'unavailable' })
})
