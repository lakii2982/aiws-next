import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { StandardWorkspace } from '../../src/workmode/aiws.ts'
import { LocalWorkMode } from '../../src/workmode/host.ts'
import { archiveConfirmation, SessionArchive } from '../../src/workmode/session-archive.ts'
import { WorkGraphService } from '../../src/workmode/service.ts'

vi.mock('node:fs/promises', async importOriginal => ({ ...await importOriginal<typeof fs>() }))
const actual = await vi.importActual<typeof fs>('node:fs/promises')
const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function fixture(createJob = true) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'work-archive-')))
  roots.push(root)
  const workspaceRoot = join(root, 'workspace')
  const jobDir = join(workspaceRoot, 'job')
  const cwd = join(root, 'selected')
  const jid = 'JOB-TEST'
  await fs.mkdir(createJob ? jobDir : workspaceRoot, {recursive: true})
  await fs.mkdir(cwd)
  return {jid, cwd, jobDir, workspaceRoot}
}

const commandFromRpc = {kind: 'user', rpcId: 'dsh-owner-request'}
function message(id: string, text: string, source: object = commandFromRpc) {
  return {type: 'user/message', data: {id, source, content: [{type: 'text', text}]}} as unknown as SessionEvent
}

it('admits only later DSH owner confirmations in the bound main session and reads back the moved result', async () => {
  const context = await fixture(false)
  const root = join(context.cwd, 'result.txt')
  const content = 'selected file content'
  await fs.writeFile(root, content)
  await fs.writeFile(join(context.cwd, 'leave.txt'), 'leave it')
  const workspace = new StandardWorkspace(context.workspaceRoot)
  vi.spyOn(workspace, 'resumeSession').mockResolvedValue({...context, title: '隔离测试', projectId: 'PRJ-TEST'})
  const events = [message('early', '盘点并归档 result.txt')]
  const header = {cwd: context.cwd, parentSession: undefined}
  const inbox = {nextTurn: [] as Array<{source: {kind: string}}>, nextStep: []}
  const agent = {id: 'A', session: {header, snapshotEvents: () => events}, inbox} as unknown as Agent
  const other = {...agent, id: 'B'} as Agent
  const agents = new Map([[agent.id, agent], [other.id, other]])
  const mode = new LocalWorkMode({effect: () => {}, agents} as unknown as Context, workspace,
    new WorkGraphService({stateFile: join(context.workspaceRoot, 'state.json')}))
  await mode.recoverController(agent)
  await mode.recoverController(other)
  const execution = AbortSignal.timeout(3000)
  const tools = mode.tools(agent)
  const previewTool = tools.find(tool => tool.name === 'work_preview_archive')!
  const archiveTool = tools.find(tool => tool.name === 'work_archive_selected')!
  const preview = await previewTool.execute({jid: context.jid, files: ['result.txt']}, execution) as Awaited<ReturnType<SessionArchive['preview']>>
  const request = {jid: context.jid, preview_id: preview.preview_id}
  expect(preview).toMatchObject({status: 'awaiting_confirmation', source: context.cwd,
    files: [{name: 'result.txt', bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex')}]})
  await expect(fs.lstat(context.jobDir)).rejects.toMatchObject({code: 'ENOENT'})
  const refusals = [
    message('continue', '继续'),
    message('relay', preview.confirmation, {kind: 'aiws-next', form: 'relay'}),
    message('fabricated', preview.confirmation, {kind: 'user'}),
    message('non-owner', preview.confirmation, {...commandFromRpc, principal: {id: 'another'}}),
    message('quoted', '请输入“' + preview.confirmation + '”'),
    {...message('model', preview.confirmation), type: 'assistant/message'} as SessionEvent,
  ]
  for (const refusal of refusals) {
    events.push(refusal)
    await expect(archiveTool.execute(request, execution)).resolves.toMatchObject({status: 'needs_user_confirmation'})
    expect(await fs.readFile(root, 'utf8')).toBe(content)
  }
  events.push(message('confirmed', preview.confirmation))
  inbox.nextTurn.push({source: {kind: 'user'}})
  await expect(archiveTool.execute(request, execution)).resolves.toMatchObject({status: 'needs_user_confirmation'})
  inbox.nextTurn.length = 0
  await expect(archiveTool.execute(request, AbortSignal.abort())).resolves.toMatchObject({status: 'needs_user_confirmation'})
  await expect(mode.tools(other).find(tool => tool.name === 'work_archive_selected')!.execute(request, execution))
    .resolves.toMatchObject({status: 'needs_preview'})
  await expect(archiveTool.execute({...request, jid: 'JOB-UNBOUND'}, execution)).rejects.toThrow('当前工作主控会话')
  expect(archiveTool.schema.safeParse({...request, confirmation: preview.confirmation}).success).toBe(false)
  await expect(fs.lstat(context.jobDir)).rejects.toMatchObject({code: 'ENOENT'})
  const result = await archiveTool.execute(request, execution) as Awaited<Extract<ReturnType<SessionArchive['execute']>, Promise<unknown>>>
  const target = join(preview.destination, 'result.txt')
  expect(result).toMatchObject({status: 'archived', confirmation_message_id: 'confirmed', receipt_verified: true,
    entries: [{name: 'result.txt', sha256: preview.files[0]!.sha256, status: 'archived', location: target}]})
  expect(JSON.parse(await fs.readFile(result.receipt, 'utf8'))).toEqual(result)
  expect(await fs.readFile(target, 'utf8')).toBe(content)
  await expect(fs.lstat(root)).rejects.toMatchObject({code: 'ENOENT'})
  expect(await fs.readFile(join(context.cwd, 'leave.txt'), 'utf8')).toBe('leave it')
  events.push(message('afterwards', '下一步'))
  await expect(archiveTool.execute(request, execution)).resolves.toEqual(result)
  await mode.recoverController(agent)
})

it.each(['directory', 'symlink', 'replaced parent'])('refuses a %s inserted at a previously absent target after preview', async change => {
  const context = await fixture(false)
  const file = join(context.cwd, 'a')
  await fs.writeFile(file, 'original')
  const archive = new SessionArchive()
  const preview = await archive.preview(context, ['a'], () => 0)
  await expect(fs.lstat(context.jobDir)).rejects.toMatchObject({code: 'ENOENT'})
  if (change === 'directory') await fs.mkdir(context.jobDir)
  else if (change === 'symlink') await fs.symlink(context.cwd, context.jobDir)
  else {
    await fs.rename(context.workspaceRoot, context.workspaceRoot + '-original')
    await fs.mkdir(context.workspaceRoot)
  }
  expect(await archive.execute(context, preview.preview_id, () => 'confirmed')).toMatchObject({status: 'failed', receipt_verified: false})
  await expect(fs.lstat(join(context.jobDir, '本机文件归档'))).rejects.toMatchObject({code: 'ENOENT'})
  expect(await fs.readFile(file, 'utf8')).toBe('original')
})

it('rejects changed versions across the entire batch before moving any file', async () => {
  const context = await fixture()
  const filenames = ['same.txt', 'changed.txt']
  for (const name of filenames) await fs.writeFile(join(context.cwd, name), 'original data')
  const archive = new SessionArchive()
  const preview = await archive.preview(context, filenames, () => 0)
  await fs.writeFile(join(context.cwd, 'changed.txt'), 'different data')
  const result = await archive.execute(context, preview.preview_id, () => 'confirmed')
  expect(result).toMatchObject({status: 'failed', receipt_verified: true,
    entries: [{name: 'same.txt', status: 'skipped'}, {name: 'changed.txt', status: 'failed'}]})
  expect(await fs.readdir(context.cwd)).toEqual(filenames.sort())
  expect(await fs.readdir(preview.destination)).toEqual([])
})

it('rejects traversal, invisible and non-regular objects, hard links, and unsafe destinations', async () => {
  const context = await fixture()
  await fs.writeFile(join(context.cwd, 'ordinary.txt'), 'data')
  await fs.writeFile(join(context.cwd, '.hidden.txt'), 'data')
  await fs.mkdir(join(context.cwd, 'directory'))
  await fs.symlink('ordinary.txt', join(context.cwd, 'alias'))
  const archive = new SessionArchive()
  for (const name of ['../ordinary.txt', '.hidden.txt', 'directory', 'alias', 'not-found', '/etc/hosts']) {
    await expect(archive.preview(context, [name], () => 0)).rejects.toThrow()
  }
  await fs.link(join(context.cwd, 'ordinary.txt'), join(context.cwd, 'hardlink'))
  await expect(archive.preview(context, ['ordinary.txt'], () => 0)).rejects.toThrow('独立普通文件')
  await fs.unlink(join(context.cwd, 'hardlink'))
  await fs.symlink(context.cwd, join(context.jobDir, '本机文件归档'))
  await expect(archive.preview(context, ['ordinary.txt'], () => 0)).rejects.toThrow('普通目录')
  expect(await fs.readFile(join(context.cwd, 'ordinary.txt'), 'utf8')).toBe('data')
  await expect(archive.preview({...context, cwd: context.workspaceRoot}, ['ordinary.txt'], () => 0)).rejects.toThrow('项目外')
})

it('does not use a confirmation that predates or targets a superseded preview', async () => {
  const context = await fixture()
  await fs.writeFile(join(context.cwd, 'a'), 'a')
  await fs.writeFile(join(context.cwd, 'b'), 'b')
  const archive = new SessionArchive()
  const first = await archive.preview(context, ['a'], () => 0)
  const second = await archive.preview(context, ['b'], () => 2)
  expect(first.confirmation).not.toBe(second.confirmation)
  const events = [message('early', second.confirmation), message('previous', first.confirmation)]
  const confirm = (floor: number, command: string) => archiveConfirmation(events, floor, command)
  expect(await archive.execute(context, first.preview_id, confirm)).toMatchObject({status: 'needs_preview'})
  expect(await archive.execute(context, second.preview_id, confirm)).toMatchObject({status: 'needs_user_confirmation'})
})

it('never overwrites a pre-created batch; rejects a cross-device rename without altering the source', async () => {
  const context = await fixture()
  const file = join(context.cwd, 'a')
  await fs.writeFile(file, 'original')
  const archive = new SessionArchive()
  const first = await archive.preview(context, ['a'], () => 0)
  await fs.mkdir(first.destination, {recursive: true})
  await fs.writeFile(join(first.destination, 'a'), 'existing')
  expect(await archive.execute(context, first.preview_id, () => 'confirmed')).toMatchObject({status: 'failed', receipt_verified: false})
  expect(await fs.readFile(join(first.destination, 'a'), 'utf8')).toBe('existing')
  expect(await fs.readFile(file, 'utf8')).toBe('original')
  const second = await archive.preview(context, ['a'], () => 0)
  vi.spyOn(fs, 'rename').mockRejectedValue(Object.assign(new Error('cross-device link'), {code: 'EXDEV'}))
  expect(await archive.execute(context, second.preview_id, () => 'confirmed')).toMatchObject({status: 'failed', receipt_verified: true,
    entries: [{name: 'a', status: 'failed', detail: 'cross-device link'}]})
  expect(await fs.readFile(file, 'utf8')).toBe('original')
})

it('preserves a competing replacement and records recovery when a moved item differs from its preview', async () => {
  const context = await fixture()
  const files = ['a', 'b', 'c']
  for (const name of files) await fs.writeFile(join(context.cwd, name), 'original ' + name)
  const archive = new SessionArchive()
  const preview = await archive.preview(context, files, () => 0)
  const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
    if (source === join(context.cwd, 'b')) {
      await actual.rename(source, join(context.cwd, 'b-kept'))
      await actual.writeFile(source, 'competing b')
      await actual.rename(source, destination)
      await actual.writeFile(source, 'current b')
      return
    }
    return actual.rename(source, destination)
  })
  const first = await archive.execute(context, preview.preview_id, () => 'confirmed')
  expect(first).toMatchObject({status: 'partial', receipt_verified: true,
    entries: [{name: 'a', status: 'archived'}, {name: 'b', status: 'needs_recovery'}, {name: 'c', status: 'skipped'}]})
  if (!('entries' in first)) throw new Error('Missing result')
  expect(await fs.readFile(first.entries[1]!.location!, 'utf8')).toBe('competing b')
  expect(await fs.readFile(join(context.cwd, 'b'), 'utf8')).toBe('current b')
  expect(await fs.readFile(join(context.cwd, 'b-kept'), 'utf8')).toBe('original b')
  expect(await fs.readFile(join(context.cwd, 'c'), 'utf8')).toBe('original c')
  const journal = JSON.parse(await fs.readFile(join(dirname(first.receipt), '执行清单.json'), 'utf8'))
  expect(journal).toMatchObject({preview_id: preview.preview_id, confirmation_message_id: 'confirmed',
    staging: dirname(first.entries[1]!.location!)})
  expect(await archive.execute(context, preview.preview_id, () => undefined)).toEqual(first)
  expect(renameSpy).toHaveBeenCalledTimes(2)
})

it('restores without overwriting when a competing destination appears after staging', async () => {
  const context = await fixture()
  const file = join(context.cwd, 'a')
  await fs.writeFile(file, 'original')
  const archive = new SessionArchive()
  const preview = await archive.preview(context, ['a'], () => 0)
  const target = join(preview.destination, 'a')
  vi.spyOn(fs, 'link').mockImplementation(async (source, destination) => {
    if (destination === target) await actual.writeFile(target, 'existing', {flag: 'wx'})
    return actual.link(source, destination)
  })
  expect(await archive.execute(context, preview.preview_id, () => 'confirmed')).toMatchObject({status: 'failed', receipt_verified: true,
    entries: [{name: 'a', status: 'restored', location: file}]})
  expect(await fs.readFile(file, 'utf8')).toBe('original')
  expect(await fs.readFile(target, 'utf8')).toBe('existing')
})

it('fails closed when the selected directory is replaced and after preview memory is lost', async () => {
  const context = await fixture()
  await fs.writeFile(join(context.cwd, 'a'), 'original')
  const archive = new SessionArchive()
  const preview = await archive.preview(context, ['a'], () => 0)
  const originalRoot = context.cwd + '-old'
  await fs.rename(context.cwd, originalRoot)
  await fs.mkdir(context.cwd)
  await fs.writeFile(join(context.cwd, 'a'), 'replacement')
  expect(await archive.execute(context, preview.preview_id, () => 'confirmed')).toMatchObject({status: 'failed',
    entries: [{name: 'a', status: 'failed', detail: '目录已改变，请重新核对'}]})
  expect(await new SessionArchive().execute(context, preview.preview_id, () => 'confirmed')).toMatchObject({status: 'needs_preview'})
  expect(await fs.readFile(join(originalRoot, 'a'), 'utf8')).toBe('original')
  expect(await fs.readFile(join(context.cwd, 'a'), 'utf8')).toBe('replacement')
})
