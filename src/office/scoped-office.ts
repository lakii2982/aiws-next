import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { resolveOfficePython } from './components.ts'
import { pdfOcrFilename, pdfOcrPython, pdfOcrSwift } from './file-capabilities.ts'

export const officeInputLimit = 24 * 1024 * 1024
const officeResultLimit = 4 * 1024 * 1024

export const inspectOffice = z.object({
  path: z.string().min(1), sheet: z.string().max(31).optional(),
  offset: z.number().int().nonnegative().max(2_000_000).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  column: z.number().int().min(1).max(16_384).optional(),
  columns: z.number().int().min(1).max(50).optional(),
  ocr: z.object({
    page: z.number().int().positive().max(100_000),
    languages: z.array(z.enum(['en-US', 'zh-Hans', 'zh-Hant'])).min(1).max(3).optional(),
  }).strict().optional(),
}).strict()

const cell = z.union([z.string().max(32_767), z.number(), z.boolean(), z.null()])
export const buildWorkbook = z.object({
  key: z.string().regex(/^[A-Za-z][\w-]{0,60}$/u),
  sheets: z.array(z.object({
    name: z.string().min(1).max(31).regex(/^[^:\\/?*\[\]\p{Cc}]+$/u),
    rows: z.array(z.array(cell).max(100)).max(1000),
  }).strict()).min(1).max(10),
}).strict().refine(input => new Set(input.sheets.map(sheet => sheet.name.toLowerCase())).size === input.sheets.length,
  '工作表名称不能重复。')

const program = String.raw`
import io, json, sys
from itertools import islice
from pathlib import Path
${pdfOcrPython}

op = sys.argv[1]
if op == 'xlsx-write':
    from openpyxl import Workbook, load_workbook
    source = json.load(sys.stdin)
    book = Workbook()
    book.remove(book.active)
    for spec in source['sheets']:
        sheet = book.create_sheet(spec['name'])
        for row in spec['rows']:
            sheet.append(row)
            for cell in sheet[sheet.max_row]:
                if isinstance(cell.value, str):
                    cell.data_type = 's'
    out = io.BytesIO()
    book.save(out)
    with io.BytesIO(out.getvalue()) as saved:
        verified = load_workbook(saved, read_only=True)
        if verified.sheetnames != [sheet['name'] for sheet in source['sheets']]:
            raise ValueError('workbook check failed')
        verified.close()
    sys.stdout.buffer.write(out.getvalue())
    sys.exit()

source = io.BytesIO(sys.stdin.buffer.read())
args = json.loads(sys.argv[2])
offset, limit = args.get('offset', 0), args.get('limit', 20)

if op == 'pdf-ocr':
    from pypdf import PdfReader
    page = args['ocr']['page']
    languages = args['ocr'].get('languages', ['en-US'])
    pages = len(PdfReader(source).pages)
    if page > pages:
        result = {'state': 'missing', 'reason': '指定页码超出原件实际页数。'}
    else:
        Path('input.pdf').write_bytes(source.getvalue())
        result = recognize_pdf_page('input.pdf', page, languages)
        if len(result.get('text', '')) > 12000:
            result['text'] = result['text'][:12000]
            result['truncated'] = True
    result.update(page=page, pages=pages, languages=languages)
    print(json.dumps(result, ensure_ascii=False))
    sys.exit()
elif op == 'xlsx':
    from openpyxl import load_workbook
    book = load_workbook(source, read_only=True, keep_links=False)
    sheet = book[args.get('sheet', book.sheetnames[0])]
    first = args.get('column', 1)
    last = min(16384, first + args.get('columns', 20) - 1)
    rows = sheet.iter_rows(min_row=offset + 1, max_row=offset + limit + 1,
                           min_col=first, max_col=last, values_only=True)
    items = list(rows)
    result = {'sheetNames': book.sheetnames, 'sheet': sheet.title, 'column': first,
              'totalRows': sheet.max_row, 'totalColumns': sheet.max_column}
    book.close()
elif op == 'docx':
    from docx import Document
    from docx.table import Table
    document = Document(source)
    records = (item for block in document.iter_inner_content() for item in (
        ({'kind': 'row', 'cells': [cell.text for cell in row.cells]} for row in block.rows)
        if isinstance(block, Table) else [{'kind': 'paragraph', 'text': block.text}]))
    items = list(islice(records, offset, offset + limit + 1))
    result = {}
elif op == 'pdf':
    try:
        from pypdf import PdfReader
        pdf = PdfReader(source)
        close = None
    except ImportError:
        import pdfplumber
        pdf = pdfplumber.open(source)
        close = pdf.close
    items = []
    pages = len(pdf.pages)
    for index in range(offset, min(pages, offset + limit + 1)):
        text = pdf.pages[index].extract_text() or ''
        items.append({'page': index + 1, 'text': text[:12000], 'truncated': len(text) > 12000})
    if close:
        close()
    result = {'pages': pages}
else:
    raise ValueError('unknown document type')
result.update(items=items[:limit], offset=offset, nextOffset=offset + limit if len(items) > limit else None)
print(json.dumps(result, ensure_ascii=False, default=str))
`

async function runOffice(operation: string, bytes: Buffer, signal: AbortSignal, params = {}, runtime?: string) {
  signal.throwIfAborted()
  const executable = runtime ?? await resolveOfficePython()
  signal.throwIfAborted()
  const scratch = await mkdtemp(join(tmpdir(), 'aiws-office-file-'))
  try {
    if (operation === 'pdf-ocr' && process.platform === 'darwin') {
      await writeFile(join(scratch, pdfOcrFilename), pdfOcrSwift, { mode: 0o600 })
    }
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: scratch, USERPROFILE: scratch,
      TMPDIR: scratch, TMP: scratch, TEMP: scratch, SystemRoot: process.env.SystemRoot,
      LANG: 'en_US.UTF-8', PYTHONIOENCODING: 'utf-8' }
    return await new Promise<Buffer>((resolve, reject) => {
      const child = spawn(executable, ['-I', '-B', '-X', 'utf8', '-c', program, operation, JSON.stringify(params)], {
        cwd: scratch, env, signal, timeout: operation === 'pdf-ocr' ? 42_000 : 25_000, stdio: ['pipe', 'pipe', 'ignore'],
      })
      const chunks: Buffer[] = []
      let size = 0
      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > officeResultLimit) child.kill('SIGKILL')
        else chunks.push(chunk)
      })
      child.stdin.on('error', () => undefined)
      child.once('error', error => reject(signal.aborted ? signal.reason : new Error('本机未能启动固定文件处理工具。', { cause: error })))
      child.once('close', code => {
        if (size > officeResultLimit) reject(new Error('文件处理回执超过限制，请缩小单次读取范围。'))
        else if (code !== 0) reject(new Error('无法处理该文件，请检查格式、页签及本机文件处理能力。'))
        else resolve(Buffer.concat(chunks, size))
      })
      child.stdin.end(bytes)
    })
  } finally { await rm(scratch, { recursive: true, force: true }) }
}

export async function readScopedOffice(format: 'xlsx' | 'docx' | 'pdf', bytes: Buffer,
  options: Omit<z.infer<typeof inspectOffice>, 'path'>, signal: AbortSignal, runtime?: string) {
  if (options.ocr && format !== 'pdf') throw new Error('指定页 OCR 仅适用于 PDF。')
  return JSON.parse((await runOffice(options.ocr ? 'pdf-ocr' : format, bytes, signal, options, runtime)).toString()) as unknown
}

export async function writeScopedWorkbook(sheets: z.infer<typeof buildWorkbook>['sheets'], signal: AbortSignal, runtime?: string) {
  const payload = Buffer.from(JSON.stringify({ sheets }))
  if (payload.length > officeInputLimit) throw new Error('表格输入超出单次生成限制。')
  return runOffice('xlsx-write', payload, signal, {}, runtime)
}
