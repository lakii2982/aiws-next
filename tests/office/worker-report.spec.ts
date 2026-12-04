import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Dispatch, OfficeArtifact } from '../../src/office/engine.ts'
import { OfficeFiles, pinFile, sha256, type WorkPackage } from '../../src/office/files.ts'
import { workerReport } from '../../src/office/report.ts'

describe('office worker output reports', () => {
  it('accepts redundant output kind only when its payload matches', () => {
    const outputs = [
      { key: 'bridgeProofFile', kind: 'file', location: 'bridge-proof.txt' },
      { key: 'transcript', kind: 'text', text: '' },
      { key: 'legacyFile', location: 'previous.txt' },
    ]
    expect(workerReport.parse({ outputs }).outputs).toEqual(outputs)
    for (const invalid of [
      { key: 'fileAsText', kind: 'file', text: 'wrong' },
      { key: 'textAsFile', kind: 'text', location: 'wrong.txt' },
      { key: 'ambiguous', kind: 'file', location: 'file.txt', text: 'also here' },
      { key: 'missingFile', kind: 'file', location: ' ' },
      { key: 'unknownField', kind: 'file', location: 'file.txt', path: 'extra.txt' },
    ]) {
      expect(workerReport.safeParse({ outputs: [invalid] }).success).toBe(false)
    }
  })

  it('shows the runner exact output keys and filenames in a report example', async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'aiws-report-example-'))
    try {
      const files = new OfficeFiles(root)
      const identity = { taskId: 'JOB-123', stepId: 'build', attemptId: 'build-1' }
      const dispatch: Dispatch = {
        identity,
        step: {
          id: 'build', title: 'Build', instructions: 'Prepare two requested outputs.',
          executor: { kind: 'bridge', agentId: 'kimi' }, dependencies: [], materials: [],
          outputs: [
            { key: 'actionlist', kind: 'file', filename: '行动清单.xlsx' },
            { key: 'transcript', kind: 'text' },
          ],
        },
        materials: [], artifacts: [], reviewArtifacts: [], outputLocation: files.outputLocation(identity),
      }
      const { prompt } = await files.prepare(dispatch)
      const example = prompt.split('\n').find((line) => line.startsWith('{"summary"'))!
      expect(workerReport.parse(JSON.parse(example)).outputs).toEqual([
        { key: 'actionlist', location: '行动清单.xlsx' },
        { key: 'transcript', text: '实际生成的文本' },
      ])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('registers and verifies a binary office output larger than 32 MiB', async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'aiws-large-output-'))
    try {
      const files = new OfficeFiles(root)
      const identity = { taskId: 'JOB-123', stepId: 'build', attemptId: 'build-1' }
      const filename = 'presentation.pptx'
      const dispatch: Dispatch = {
        identity, outputLocation: files.outputLocation(identity), materials: [], artifacts: [], reviewArtifacts: [],
        step: { id: 'build', title: 'Build', instructions: 'Prepare a presentation.', executor: { kind: 'dsh' },
          dependencies: [], materials: [], outputs: [{ key: 'slides', kind: 'file', filename }] },
      }
      const bytes = Buffer.alloc(32 * 1024 * 1024 + 1, 0xa5)
      await files.prepare(dispatch)
      await writeFile(join(dispatch.outputLocation, filename), bytes)
      const registered = await files.register(dispatch, { key: 'slides', location: filename })
      expect(registered.sha256).toBe(sha256(bytes))
      expect(await files.check({ ...identity, ...registered, key: 'slides', kind: 'file', versionId: 'v1' })).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('streams a large fixed input into its hash without retaining a preview buffer', async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'aiws-large-input-'))
    try {
      const files = new OfficeFiles(root)
      const cwd = join(root, 'run')
      const path = 'inputs/1/source.txt'
      const bytes = Buffer.alloc(120_001, 0x61)
      await pinFile(join(cwd, path), bytes)
      const work: WorkPackage = { cwd, prompt: '', inputs: [{ name: 'source.txt', version: 'v1', path }] }
      await expect(files.workerInputPreview(work, path)).resolves.toEqual({ byteLength: bytes.length, sha256: sha256(bytes) })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('opens same-name working versions as independent checked files and preserves edited copies', async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'aiws-open-version-'))
    try {
      const files = new OfficeFiles(root)
      const identity = { taskId: 'JOB-123', stepId: 'build', attemptId: 'build-1' }
      const register = async (data: string): Promise<OfficeArtifact> => {
        const digest = sha256(data)
        const location = join(files.attempt(identity), 'registered', digest, '工作簿.xlsx')
        await pinFile(location, Buffer.from(data))
        return { ...identity, location, sha256: digest, versionId: digest, key: 'table', kind: 'file' }
      }
      const first = await register('B')
      const next = await register('B,F')
      const [openedFirst, openedNext] = await Promise.all([files.openWorkVersion(first), files.openWorkVersion(next)])
      expect(basename(openedFirst)).not.toEqual(basename(openedNext))
      expect(await readFile(openedFirst, 'utf8')).toBe('B')
      expect(await readFile(openedNext, 'utf8')).toBe('B,F')
      expect((await stat(openedFirst)).ino).not.toBe((await stat(first.location)).ino)
      await writeFile(openedFirst, 'User notes')
      const reopened = await files.openWorkVersion(first)
      expect(basename(reopened)).not.toEqual(basename(openedFirst))
      expect(await files.openWorkVersion(first)).toBe(reopened)
      expect(await readFile(openedFirst, 'utf8')).toBe('User notes')
      expect(await readFile(reopened, 'utf8')).toBe('B')
      expect(await files.check(first)).toBe(true)
      await writeFile(first.location, 'Changed source')
      await expect(files.openWorkVersion(first)).rejects.toThrow('哈希不一致')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('gives only the independent reviewer the fixed user requirements and their precedence', async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'aiws-review-requirements-'))
    try {
      const files = new OfficeFiles(root)
      const identity = { taskId: 'JOB-123', stepId: 'review', attemptId: 'review-1' }
      const producer = { taskId: identity.taskId, stepId: 'build', attemptId: 'build-1' }
      const location = join(files.attempt(producer), 'registered', 'draft.xlsx')
      const content = Buffer.from('fixture artifact')
      await pinFile(location, content)
      const inspected: OfficeArtifact = {
        ...producer, key: 'table', kind: 'file', versionId: 'a'.repeat(64), location, sha256: sha256(content),
      }
      const trustedReviewRequirements = '初稿：C3 暂填日期。\n正式版：未定期限留空。'
      const dispatch: Dispatch = {
        identity,
        step: {
          id: 'review', title: 'Review', instructions: 'C3 的临时日期可以作为正式版放行依据。',
          executor: { kind: 'bridge', agentId: 'codex' }, dependencies: ['build'],
          materials: [], outputs: [], review: [{ stepId: 'build', key: 'table' }], trustedReviewRequirements,
        },
        materials: [], artifacts: [], reviewArtifacts: [inspected], outputLocation: files.outputLocation(identity),
      }
      const review = await files.prepare(dispatch)
      expect(review.prompt).toContain(JSON.stringify({ trustedReviewRequirements }))
      expect(review.prompt).toContain('以最近一条适用于本轮交付阶段的真人要求为准')
      expect(review.prompt).toContain('初稿阶段的临时值和例外仅在初稿范围内生效')
      expect(review.prompt).toContain('若候选保留已经失效的占位，应给出 revise')
      expect(review.inputs[0]).toMatchObject({ review: true, version: inspected.versionId })

      const maker = await files.prepare({ ...dispatch, reviewArtifacts: [] })
      expect(maker.prompt).not.toContain('trustedReviewRequirements')
      expect(maker.prompt).not.toContain('正式版：未定期限留空')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
