import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveOfficePython } from './components.ts'

export const fileCapabilities = ['xlsx-read-write', 'docx-read', 'pdf-text', 'pdf-ocr'] as const
export type FileCapability = typeof fileCapabilities[number]

export interface FileCapabilityEvidence {
  capability: FileCapability
  evidenceId: string
  checkedAt?: string
  runtime?: string
  tool?: string
}

export interface FileCapabilityCheck {
  capability: FileCapability
  available: boolean
  checkedAt: string
  runtime?: string
  tool?: string
  evidenceId?: string
  reason?: string
}

interface ShellRequest {
  command: string
  workdir: string
  timeoutMs: number
  stdoutMaxBytes: number
  env?: Record<string, string>
}

/** The same DSH Shell service used by the worker preset. */
export interface FileProbeShell {
  resolve(request: ShellRequest): unknown
  execute(spec: unknown): Promise<{ result(): Promise<{
    exitCode: number | null
    timedOut: boolean
    stdout: { text: string; truncated: boolean }
    sandbox?: { denied: boolean }
  }> }>
}

const probeFilename = 'office-file-probe.py'
const marker = 'OFFICE 8374'
export const pdfOcrFilename = 'office-ocr.swift'
export const pdfOcrPython = String.raw`
def recognize_pdf_page(filename, page, languages):
    import shutil
    import subprocess
    import sys
    language_codes = {'en-US': 'eng', 'zh-Hans': 'chi_sim', 'zh-Hant': 'chi_tra'}
    ran = False
    if shutil.which('tesseract') and shutil.which('pdftoppm'):
        try:
            models = subprocess.run(['tesseract', '--list-langs'], capture_output=True, check=True, timeout=4)
            selected = [language_codes[lang] for lang in languages]
            if not set(selected).issubset(models.stdout.decode('utf-8', 'replace').splitlines()):
                raise RuntimeError('language packs missing')
            subprocess.run(['pdftoppm', '-png', '-singlefile', '-f', str(page), '-l', str(page), '-r', '150', filename, 'office-page'],
                capture_output=True, check=True, timeout=6)
            result = subprocess.run(['tesseract', 'office-page.png', 'stdout', '-l', '+'.join(selected)],
                capture_output=True, check=True, timeout=10)
            ran = True
            text = result.stdout.decode('utf-8', 'replace').strip()
            if text:
                return {'state': 'recognized', 'text': text, 'tool': 'pdftoppm + Tesseract'}
        except (OSError, RuntimeError, subprocess.SubprocessError):
            pass
    if sys.platform == 'darwin' and shutil.which('swift'):
        try:
            result = subprocess.run(['swift', 'office-ocr.swift', filename, str(page), *languages],
                capture_output=True, check=True, timeout=18)
            ran = True
            text = result.stdout.decode('utf-8', 'replace').strip()
            if text:
                return {'state': 'recognized', 'text': text, 'tool': 'PDFKit + Vision'}
        except (OSError, subprocess.SubprocessError):
            pass
    reason = '扫描页识别未返回文字，保留未核缺口。' if ran else '本机没有可用的扫描页处理入口或所需语言。'
    return {'state': 'missing', 'reason': reason}
`
const pythonProbe = String.raw`import base64
import json
import shutil
import subprocess
import sys
from pathlib import Path

MARKER = 'OFFICE 8374'
${pdfOcrPython}

def xlsx():
    from openpyxl import Workbook, load_workbook
    book = Workbook()
    book.active['B3'] = MARKER
    book.active['C3'] = 8374
    book.save('sample.xlsx')
    book = load_workbook('sample.xlsx', read_only=True)
    values = (book.active['B3'].value, book.active['C3'].value)
    book.close()
    if values != (MARKER, 8374):
        raise ValueError('xlsx round trip')
    return 'openpyxl'

def docx():
    from docx import Document
    source = Document()
    source.add_paragraph(MARKER)
    source.save('sample.docx')
    if [p.text for p in Document('sample.docx').paragraphs] != [MARKER]:
        raise ValueError('docx round trip')
    return 'python-docx'

def stream(data, attrs=b''):
    return b'<< /Length %d %s >>\nstream\n' % (len(data), attrs) + data + b'\nendstream'

def pdf(content, resource, payload):
    objects = [b'<< /Type /Catalog /Pages 2 0 R >>',
        b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 480 110] /Resources ' + resource + b' /Contents 4 0 R >>',
        stream(content), payload]
    data = b'%PDF-1.4\n'
    offsets = []
    for index, item in enumerate(objects, 1):
        offsets.append(len(data))
        data += b'%d 0 obj\n' % index + item + b'\nendobj\n'
    xref = len(data)
    data += b'xref\n0 6\n0000000000 65535 f \n'
    data += b''.join(b'%010d 00000 n \n' % offset for offset in offsets)
    data += b'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n' % xref
    Path('sample.pdf').write_bytes(data)

def extract_pdf():
    pdf(b'BT /F1 40 Tf 30 35 Td (' + MARKER.encode('ascii') + b') Tj ET',
        b'<< /Font << /F1 5 0 R >> >>', b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
    try:
        import pdfplumber
        with pdfplumber.open('sample.pdf') as source:
            if MARKER in (source.pages[0].extract_text() or ''):
                return 'pdfplumber'
    except ImportError:
        pass
    try:
        from pypdf import PdfReader
        if MARKER in PdfReader('sample.pdf').pages[0].extract_text():
            return 'pypdf'
    except ImportError:
        pass
    if shutil.which('pdftotext'):
        result = subprocess.run(['pdftotext', 'sample.pdf', '-'], capture_output=True, check=True, timeout=4)
        if MARKER.encode('ascii') in result.stdout:
            return 'pdftotext'
    raise RuntimeError('需要 pdfplumber、pypdf 或 pdftotext，且能从样本页读到已知文本')

def scan_pdf():
    # Fixed 1-bit raster with the marker rendered as pixels. The PDF has no text layer.
    pixels = base64.b64decode(
        'eJztmD1ypDAQRkUREOIb6ChcazOY2mCvhWuDvQauvYCcEVD09tdiQGamHDVeB98rj6yZoXhCo59WixBCCCGEEEIIIYQQQgghhBBCCCGEkO/BElqR8aWSpQpR/ogM'
        'teR6/moO+lEInV765ulNoc43noPWtB4CZKFBqcWkyhDQDBk8vVOo4Apdyt41hF6snps0qlK/br29I55v92p3o0+z15o0HN7g6R3wfIU3bd4GTbKuaDfv6u'
        'ld7bcLL0FSpTev9CH1fbJxtTWpRsXbu9SSWuvBhK6sZOyWJtdXbUSnhT60jC2Gt6e3kbm1W6eoRS1jr4XV8VXU4qb1KeYZ5YZK9daFVwft7fC2c7RhnLo'
        'LvDZt7daCkaUiq2dvZ95ZnL36ZOtn3uWYtq7eqcNgOrwrlorN26I31NuL/PX26jDS37PwNoe3Oby/vb3oxLHwLu2jV18/xXn+2iTpD+8cse88eHFB9PR'
        'WT7zvub5u3pC9a/TcF+qzF+XmzevHWl3lTc+9MnSD/k91vmyJo7e3O7yp8E7YF2Ro/4NXS9uKmq/14qfFjgjvfIH32Bc2bzx5EeB1X+9d9DX3/t593'
        '79728M7wKmfJrnA+1Ijtul2L+oaeqA9U4uZhiX6Am+wgC7uXguogu0aGFNTjyX6Cm/IrtKL9QrvdE+Y7Mov8lp8JbZ1wFjZhujtfdLPd+9of+sl3vO4'
        'QvCuXuzGd28QO5x5evtjHm37Aupn7w87nDl6p/5YN2a7d45j29K7bIckJ6on3rfC+27SV3fvZ3HO4b3lg5Sj97O4Dt7JvAjrfL3nOHZpPsbPkzXtl0g'
        '+KLrxLG4vzwvmXfODes6j8znlwdvrW2yDIq7rRj4Pfjwf3QpvgnfOXs/1+cE7oN9tHiF+jvrpdiz19X48d2svD736shfx8xzRjM7fizyDheY40q/IM2'
        'g7crwRLOmAtIO/1/IqpXfa8jltTjGtqE3+XkvalN57HqnaU2rxEq891D6uKqQI+81r+To04wqvPVQxnpeTd8DbC7x288K7bnnRasuLjvD2/t4ZIwjr74'
        'yba2VoLA9sCbqo/VHtl7rmgQkhhBBCCCGEEEIIIYQQQgghhBBCCCGEEEIIIeR78w8NWitW')
    image_info = (b'/Type /XObject /Subtype /Image /Width 960 /Height 216 '
        b'/ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /FlateDecode')
    pdf(b'q 480 0 0 108 0 0 cm /Image1 Do Q', b'<< /XObject << /Image1 5 0 R >> >>',
        stream(pixels, image_info))
    result = recognize_pdf_page('sample.pdf', 1, ['en-US'])
    if MARKER in ' '.join(result.get('text', '').upper().split()):
        return result['tool'] + ' (English sample)'
    raise RuntimeError('扫描页识别未返回样本字符，需要可运行的 PDF 渲染和 OCR 工具')

probes = {'xlsx-read-write': xlsx, 'docx-read': docx, 'pdf-text': extract_pdf, 'pdf-ocr': scan_pdf}
try:
    tool = probes[sys.argv[1]]()
    print(json.dumps({'marker': MARKER, 'runtime': sys.executable, 'tool': tool}))
except ImportError as error:
    print(json.dumps({'reason': '当前 Python 缺少模块 ' + str(error.name)}))
except subprocess.TimeoutExpired:
    print(json.dumps({'reason': '样本文件处理超时'}))
except (subprocess.CalledProcessError, OSError):
    print(json.dumps({'reason': '样本文件处理命令失败，请检查工具及其可用范围'}))
except RuntimeError as error:
    print(json.dumps({'reason': str(error)}))
except Exception:
    print(json.dumps({'reason': '无法从样本文件验证已知内容'}))
`

export const pdfOcrSwift = `import AppKit
import PDFKit
import Vision

let args = CommandLine.arguments
guard args.count >= 4, let number = Int(args[2]), number > 0,
    let document = PDFDocument(url: URL(fileURLWithPath: args[1])),
    let page = document.page(at: number - 1) else { exit(2) }
let longEdge: CGFloat = 1800
let thumbnail = page.thumbnail(of: NSSize(width: longEdge, height: longEdge), for: .mediaBox)
var rect = NSRect(origin: .zero, size: thumbnail.size)
guard let image = thumbnail.cgImage(forProposedRect: &rect, context: nil, hints: nil) else { exit(2) }
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = Array(args.dropFirst(3))
try VNImageRequestHandler(cgImage: image).perform([request])
print((request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " "))
`

export class OfficeFileProbes {
  private readonly cache = new WeakMap<FileProbeShell, Map<string, {
    result: Promise<FileCapabilityCheck>
    expires: number
  }>>()

  async checks(shell: FileProbeShell | undefined, root: string, capabilities: readonly FileCapability[],
    python?: string): Promise<FileCapabilityCheck[]> {
    const requested = [...new Set(capabilities)]
    if (!shell || !requested.length) return Promise.all(requested.map(capability => this.check(shell, root, capability)))
    const runtime = python ?? await resolveOfficePython().catch(() => undefined)
    if (!runtime) return requested.map(capability => ({ capability, available: false, checkedAt: new Date().toISOString(),
      reason: '内置 Core 的锁定 Python 环境不可用' }))
    return Promise.all(requested.map(capability => this.check(shell, root, capability, runtime)))
  }

  private check(shell: FileProbeShell | undefined, root: string, capability: FileCapability, python?: string) {
    if (!shell) return Promise.resolve({ capability, available: false, checkedAt: new Date().toISOString(), reason: 'DSH Shell 服务不可用' })
    const cached = this.cache.get(shell) ?? new Map()
    this.cache.set(shell, cached)
    const key = JSON.stringify([root, capability, python])
    const existing = cached.get(key)
    if (existing && existing.expires > Date.now()) return existing.result
    const entry = { result: this.run(shell, root, capability, python), expires: Infinity }
    cached.set(key, entry)
    void entry.result.then(result => { entry.expires = Date.now() + (result.available ? 60_000 : 8_000) })
    return entry.result
  }

  private async run(shell: FileProbeShell, root: string, capability: FileCapability, python?: string): Promise<FileCapabilityCheck> {
    const verified = { capability, checkedAt: new Date().toISOString() }
    let directory: string | undefined
    try {
      directory = await mkdtemp(join(root, 'file-probe-'))
      await writeFile(join(directory, probeFilename), pythonProbe, { mode: 0o600 })
      if (capability === 'pdf-ocr' && process.platform === 'darwin') {
        await writeFile(join(directory, pdfOcrFilename), pdfOcrSwift, { mode: 0o600 })
      }
      const interpreter = process.platform === 'win32' ? (python ? '& $env:AIWS_OFFICE_PROBE_PYTHON' : 'python')
        : python ? '"$AIWS_OFFICE_PROBE_PYTHON"' : 'python3'
      const request = shell.resolve({
        command: `${interpreter} ${probeFilename} ${capability}`, workdir: directory,
        env: python ? { AIWS_OFFICE_PROBE_PYTHON: python } : undefined,
        timeoutMs: capability === 'pdf-ocr' ? 38_000 : 8_000, stdoutMaxBytes: 4096,
      })
      const result = await (await shell.execute(request)).result()
      if (result.sandbox?.denied) return { ...verified, available: false, reason: 'DSH Shell 无权处理样本目录' }
      if (result.timedOut) return { ...verified, available: false, reason: 'DSH 样本探测超时' }
      if (result.exitCode !== 0 || result.stdout.truncated) {
        return { ...verified, available: false, reason: '指定的 Python 或文件处理工具在 DSH Shell 中无法运行' }
      }
      const report = JSON.parse(result.stdout.text) as { marker?: unknown; runtime?: unknown; tool?: unknown; reason?: unknown }
      if (report.marker === marker && typeof report.runtime === 'string' && typeof report.tool === 'string') {
        return { ...verified, available: true, evidenceId: 'dsh-office-sample-v1', runtime: report.runtime, tool: report.tool }
      }
      return { ...verified, available: false, reason: typeof report.reason === 'string' ? report.reason : '样本探测未返回已知结果' }
    } catch {
      return { ...verified, available: false, reason: '无法取得 DSH Shell 的样本处理回执' }
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
