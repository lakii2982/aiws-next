import { execFile } from 'node:child_process'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import { fileCapabilities, OfficeFileProbes, type FileProbeShell } from '../../src/office/file-capabilities.ts'

it('shares overlapping file probes, rejects incorrect sample content and cleans up fixtures', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aiws-probe-test-'))
  try {
    const resolve = vi.fn((spec: Parameters<FileProbeShell['resolve']>[0]) => spec)
    const execute = vi.fn<FileProbeShell['execute']>(async request => ({ result: async () => {
      const { command } = request as ReturnType<typeof resolve>
      return { exitCode: 0, timedOut: false, stdout: { truncated: false, text: JSON.stringify({
        marker: command.endsWith('xlsx-read-write') ? 'OFFICE 8374' : 'similar but incorrect value',
        runtime: '/fixture/python3', tool: 'fixture',
      }) } }
    } }))
    const probe = new OfficeFileProbes()
    const shell = { resolve, execute }
    expect(await probe.checks(shell, root, [])).toEqual([])
    expect(execute).not.toHaveBeenCalled()
    const [first, overlapping] = await Promise.all([probe.checks(shell, root, ['xlsx-read-write', 'pdf-ocr'], '/fixture/python3'),
      probe.checks(shell, root, ['xlsx-read-write'], '/fixture/python3')])
    expect(first[0]).toMatchObject({ capability: 'xlsx-read-write', available: true, runtime: '/fixture/python3' })
    expect(first[1]).toMatchObject({ capability: 'pdf-ocr', available: false, reason: '样本探测未返回已知结果' })
    expect(overlapping).toEqual(first.slice(0, 1))
    expect(execute).toHaveBeenCalledTimes(2)
    expect(await readdir(root)).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

const runtime = process.env.AIWS_OFFICE_TEST_PYTHON
it.skipIf(!runtime)('processes real XLSX, DOCX and PDF fixtures through the selected Python runtime', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aiws-probe-real-test-'))
  try {
    const exec = promisify(execFile)
    const shell: FileProbeShell = { resolve: spec => spec, execute: async raw => ({ result: async () => {
      const spec = raw as Parameters<FileProbeShell['resolve']>[0]
      const { stdout } = await exec(runtime!, ['office-file-probe.py', spec.command.split(' ').at(-1)!], {
        cwd: spec.workdir, timeout: spec.timeoutMs, maxBuffer: spec.stdoutMaxBytes,
      })
      return { exitCode: 0, timedOut: false, stdout: { text: stdout, truncated: false } }
    } }) }
    const checks = await new OfficeFileProbes().checks(shell, root, fileCapabilities, runtime)
    const [xlsx, docx, pdf, scan] = checks
    expect(xlsx).toMatchObject({ available: true, tool: 'openpyxl' })
    expect(docx).toMatchObject({ available: true, tool: 'python-docx' })
    expect(pdf).toMatchObject({ available: true, tool: expect.stringMatching(/pdf/u) })
    expect(scan).toMatchObject({ available: expect.any(Boolean) })
    if (scan?.available) expect(scan.tool).toMatch(/Vision|Tesseract/u)
    else expect(scan?.reason).toBeTruthy()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 45_000)
