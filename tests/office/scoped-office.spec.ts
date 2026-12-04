import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { bundledCore, resolveOfficePython } from '../../src/office/components.ts'
import { OfficeFiles, sha256 } from '../../src/office/files.ts'
import { buildWorkbook, readScopedOffice, writeScopedWorkbook } from '../../src/office/scoped-office.ts'

it('checks fixed file identity before exposing bytes to a processing tool', async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'aiws-file-scope-')))
  try {
    await mkdir(join(cwd, 'inputs'))
    const path = 'inputs/fixed.xlsx'
    const original = Buffer.from('synthetic workbook bytes')
    await writeFile(join(cwd, path), original)
    await writeFile(join(cwd, 'private.xlsx'), 'synthetic private data')
    const files = new OfficeFiles(cwd)
    const work = { cwd, prompt: '', inputs: [{ path, name: 'fixed.xlsx', version: 'fixture-version', sha256: sha256(original) }] }
    expect((await files.workerInputPreview(work, path)).bytes).toEqual(original)
    await expect(files.workerInputPreview(work, 'private.xlsx')).rejects.toThrow('固定输入清单')
    await writeFile(join(cwd, path), 'changed')
    await expect(files.workerInputPreview(work, path)).rejects.toThrow('哈希不一致')
  } finally { await rm(cwd, { recursive: true, force: true }) }
})

const useBundledRuntime = process.env.AIWS_OFFICE_TEST_LOCKED === '1'
it.skipIf(!useBundledRuntime && !process.env.AIWS_OFFICE_PYTHON)('builds and independently reads a real workbook through the scoped Python', async () => {
  const signal = new AbortController().signal
  const override = process.env.AIWS_OFFICE_PYTHON
  if (override) expect(await resolveOfficePython()).toBe(override)
  else {
    const { stdout } = await promisify(execFile)(process.execPath, [bundledCore, '--python-path'])
    expect(await resolveOfficePython()).toBe(stdout.trim())
  }
  const { sheets } = buildWorkbook.parse({ key: 'summary', sheets: [{ name: '核对', rows: [['SKU', '价格'], ['DEMO-01', 123.5], ['=WEBSERVICE("https://example.test")', null]] }] })
  const workbook = await writeScopedWorkbook(sheets, signal)
  expect(workbook.subarray(0, 2).toString()).toBe('PK')
  const page = await readScopedOffice('xlsx', workbook, { sheet: '核对', offset: 1, limit: 1, columns: 2 }, signal)
  expect(page).toMatchObject({ sheet: '核对', items: [['DEMO-01', 123.5]], offset: 1, nextOffset: 2, totalRows: 3 })
  const last = await readScopedOffice('xlsx', workbook, { sheet: '核对', offset: 2, limit: 1, columns: 2 }, signal)
  expect(last).toMatchObject({ items: [['=WEBSERVICE("https://example.test")', null]], nextOffset: null })
}, 45_000)

it.skipIf(process.env.AIWS_OFFICE_TEST_OCR !== '1')('uses the locked runtime to recognize only the requested page of a scanned PDF', async () => {
  const runtime = await resolveOfficePython()
  const { stdout: bytes } = await promisify(execFile)(runtime, ['-c', `
import io, sys
from PIL import Image, ImageDraw, ImageFont

def page(text):
    image = Image.new('RGB', (1000, 480), 'white')
    ImageDraw.Draw(image).text((70, 160), text, fill='black', font=ImageFont.load_default(size=78))
    return image

buffer = io.BytesIO()
page('FIRST PAGE 4127').save(buffer, 'PDF', save_all=True, append_images=[page('OFFICE 8374')])
sys.stdout.buffer.write(buffer.getvalue())
`], { encoding: 'buffer' })
  const signal = new AbortController().signal
  const text = await readScopedOffice('pdf', bytes, { offset: 1, limit: 1 }, signal)
  expect(text).toMatchObject({ items: [{ page: 2, text: '' }], pages: 2 })
  const scan = await readScopedOffice('pdf', bytes, { ocr: { page: 2, languages: ['en-US'] } }, signal)
  expect(scan).toMatchObject({ state: 'recognized', page: 2, pages: 2, languages: ['en-US'], text: expect.stringMatching(/OFFICE\s+8374/u) })
  expect(scan).not.toMatchObject({ text: expect.stringContaining('FIRST PAGE') })
  expect(await readScopedOffice('pdf', bytes, { ocr: { page: 3 } }, signal)).toMatchObject({ state: 'missing', page: 3, pages: 2 })
}, 50_000)
