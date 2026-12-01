import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const exec = promisify(execFile)
const here = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const get = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined
const actions = get('--actions')
const brief = get('--brief')
const expected = get('--expect') ?? 'accept'
const render = args.includes('--render')
if (!actions || !brief || !['accept', 'reject'].includes(expected)) {
  console.error('Usage: node verify-sample.mjs --actions <xlsx> --brief <docx> [--expect accept|reject] [--render]')
  process.exit(2)
}

const hash = async filename => crypto.createHash('sha256').update(await fs.readFile(filename)).digest('hex')
const decode = value => value
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
const xmlText = xml => decode([...xml.matchAll(/<[^>]*t[^>]*>(.*?)<\/[^>]*t>/gs)].map(match => match[1].replace(/<[^>]+>/g, '')).join(''))
const column = reference => reference.match(/^[A-Z]+/)?.[0] ?? ''
const attribute = (text, name) => text.match(new RegExp('\\b' + name + '="([^"]+)"'))?.[1]
const resolveZipTarget = (source, target) => target.startsWith('/')
  ? path.posix.normalize(target.slice(1))
  : path.posix.normalize(path.posix.join(path.posix.dirname(source), target))

async function zipText(file, entry) {
  return (await exec('unzip', ['-p', file, entry], { maxBuffer: 8 * 1024 * 1024 })).stdout
}

async function workbookSheets(file) {
  const [workbook, rels, shared] = await Promise.all([
    zipText(file, 'xl/workbook.xml'),
    zipText(file, 'xl/_rels/workbook.xml.rels'),
    zipText(file, 'xl/sharedStrings.xml').catch(() => ''),
  ])
  const strings = [...shared.matchAll(/<si[^>]*>(.*?)<\/si>/gs)].map(match => xmlText(match[1]))
  const targets = new Map([...rels.matchAll(/<Relationship\s+([^>]*)\/>/g)]
    .map(match => [attribute(match[1], 'Id'), resolveZipTarget('xl/workbook.xml', attribute(match[1], 'Target'))]))
  const sheets = new Map()
  for (const match of workbook.matchAll(/<[^>]*sheet\s+([^>]*)\/>/g)) {
    const name = attribute(match[1], 'name')
    const target = targets.get(attribute(match[1], 'r:id'))
    if (!target) continue
    const sheet = await zipText(file, target)
    const rows = []
    for (const row of sheet.matchAll(/<(?:\w+:)?row[^>]*>(.*?)<\/(?:\w+:)?row>/gs)) {
      const values = {}
      for (const cell of row[1].matchAll(/<(?:\w+:)?c\s+([^>]*)>(.*?)<\/(?:\w+:)?c>|<(?:\w+:)?c\s+([^>]*)\/>/gs)) {
        const attributes = cell[1] ?? cell[3] ?? ''
        const body = cell[2] ?? ''
        const ref = attributes.match(/\br="([^"]+)"/)?.[1]
        if (!ref) continue
        const type = attributes.match(/\bt="([^"]+)"/)?.[1]
        const raw = body.match(/<(?:\w+:)?v>(.*?)<\/(?:\w+:)?v>/s)?.[1] ?? ''
        values[column(ref)] = type === 's' ? strings[Number(raw)] ?? '' : type === 'inlineStr' ? xmlText(body) : decode(raw)
      }
      if (Object.values(values).some(Boolean)) rows.push(values)
    }
    sheets.set(decode(name), rows)
  }
  return sheets
}

const words = value => String(value ?? '').replace(/\s+/g, '')
const includes = (value, expectedText) => words(value).includes(words(expectedText))
const findRow = (rows, action) => rows.find(row => includes(row.A, action))
const isPending = value => /待确认|未定|空|待补/.test(String(value ?? ''))
const sourceHas = (value, text) => includes(value, text)
const wordTableRows = xml => [...xml.matchAll(/<(?:\w+:)?tr[^>]*>(.*?)<\/(?:\w+:)?tr>/gs)].map(row =>
  [...row[1].matchAll(/<(?:\w+:)?tc[^>]*>(.*?)<\/(?:\w+:)?tc>/gs)].map(cell => xmlText(cell[1])))
const findBriefRow = (rows, action) => rows.find(row => includes(row[0], action))
const wordParagraphs = xml => [...xml.matchAll(/<(?:\w+:)?p(?:\s[^>]*)?>(.*?)<\/(?:\w+:)?p>/gs)]
  .map(match => xmlText(match[1])).filter(Boolean)
const dataRowsAfterHeader = (rows, header) => {
  const index = rows.findIndex(row => header.every(([column, value]) => includes(row[column], value)))
  return index < 0 ? [] : rows.slice(index + 1).filter(row => Object.values(row).some(value => String(value ?? '').trim()))
}
const actionNames = ['核对库存', '发送培训通知', '补充设备清册']
const briefEntry = (rows, paragraphs, action) => {
  const row = findBriefRow(rows, action)
  if (row) return { row, text: row.join(' '), natural: false }
  const at = paragraphs.findIndex(paragraph => includes(paragraph, action))
  if (at < 0) return undefined
  const end = paragraphs.findIndex((paragraph, index) => index > at && actionNames.some(name => includes(paragraph, name)))
  return { row: undefined, text: paragraphs.slice(at, end < 0 ? undefined : end).join(' '), natural: true }
}
const namedOwner = (entry, expected) => Boolean(entry) && (entry.row ? entry.row[1] === expected
  : includes(entry.text, expected) && !['林青', '秦舟'].some(name => name !== expected && includes(entry.text, name)))
async function checkOnePage(file) {
  if (!render) return { requested: false, pages: null }
  const office = process.env.AIWS_OFFICE_BIN
  if (!office) throw new Error('--render needs AIWS_OFFICE_BIN set to a headless LibreOffice executable')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aiws-brief-'))
  try {
    await exec(office, ['--headless', '--convert-to', 'pdf', '--outdir', dir, file], { timeout: 30_000 })
    const pdf = path.join(dir, path.basename(file, '.docx') + '.pdf')
    const { stdout } = await exec('pdfinfo', [pdf])
    const pages = Number(stdout.match(/^Pages:\s+(\d+)/m)?.[1])
    return { requested: true, pages, one_page: pages === 1 }
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

const [sheets, briefXml, renderResult] = await Promise.all([
  workbookSheets(actions),
  zipText(brief, 'word/document.xml'),
  checkOnePage(brief),
])
const actionRows = sheets.get('行动项') ?? []
const pendingRows = sheets.get('待确认') ?? []
const actionWorkRows = dataRowsAfterHeader(actionRows, [['A', '行动项'], ['B', '负责人'], ['C', '日期'], ['D', '状态'], ['E', '来源']])
const pendingWorkRows = dataRowsAfterHeader(pendingRows, [['A', '事项'], ['B', '待确认内容'], ['C', '来源']])
const inventory = findRow(actionRows, '核对库存')
const training = findRow(actionRows, '发送培训通知')
const equipment = findRow(actionRows, '补充设备清册')
const pendingTraining = findRow(pendingRows, '发送培训通知')
const pendingEquipment = findRow(pendingRows, '补充设备清册')
const briefText = xmlText(briefXml)
const briefRows = wordTableRows(briefXml)
const paragraphs = wordParagraphs(briefXml)
const briefInventory = briefEntry(briefRows, paragraphs, '核对库存')
const briefTraining = briefEntry(briefRows, paragraphs, '发送培训通知')
const briefEquipment = briefEntry(briefRows, paragraphs, '补充设备清册')
const inputExpected = JSON.parse(await fs.readFile(path.join(here, 'deliverables', '输入材料哈希.json'), 'utf8'))
const inputActual = Object.fromEntries(await Promise.all(Object.keys(inputExpected).map(async name => [name, await hash(path.join(here, 'inputs', name))])))
const inputHashesMatch = Object.keys(inputExpected).length === Object.keys(inputActual).length &&
  Object.entries(inputExpected).every(([name, value]) => inputActual[name] === value)
const checks = {
  '输入材料哈希': inputHashesMatch,
  '行动项恰三项': actionWorkRows.length === 3 && actionNames.every(item => actionWorkRows.filter(row => includes(row.A, item)).length === 1),
  '待确认恰两项': pendingWorkRows.length === 2 && [pendingTraining, pendingEquipment].every(Boolean),
  '库存负责人日期来源': inventory?.B === '林青' && includes(inventory?.C, '12 月 4 日') &&
    sourceHas(inventory?.E, '原事项表第 2 行') && sourceHas(inventory?.E, '会议纪要 A 第 2 段') && sourceHas(inventory?.E, '会议纪要 B 第 1 段'),
  '培训原日期与待确认': training?.B === '秦舟' && includes(training?.C, '12 月 8 日') && isPending(training?.D) &&
    sourceHas(training?.E, '原事项表第 3 行') && sourceHas(training?.E, '会议纪要 B 第 2 段') &&
    Boolean(pendingTraining) && includes(Object.values(pendingTraining).join(' '), '12 月 6 日'),
  '设备清册待确认与来源': Boolean(equipment) && isPending(equipment.B) && isPending(equipment.C) && isPending(equipment.D) &&
    sourceHas(equipment.E, '会议纪要 A 第 3 段') && Boolean(pendingEquipment) &&
    /负责人/.test(Object.values(pendingEquipment).join(' ')) && /日期/.test(Object.values(pendingEquipment).join(' ')),
  '简报逐行字段与两项待确认': namedOwner(briefInventory, '林青') && includes(briefInventory?.text, '12 月 4 日') &&
    namedOwner(briefTraining, '秦舟') && includes(briefTraining?.text, '12 月 8 日') && isPending(briefTraining?.text) && includes(briefTraining?.text, '12 月 6 日') &&
    isPending(briefEquipment?.text) &&
    includes(briefText, '发送培训通知') && includes(briefText, '12 月 6 日') && isPending(briefText) &&
    includes(briefText, '补充设备清册') && /负责人/.test(briefText) && /日期/.test(briefText),
  '简报来源': includes(briefText, '原事项表') &&
    (includes(briefText, '会议纪要 A 第 2、3 段') ||
      (includes(briefText, '会议纪要 A 第 2 段') && includes(briefText, '会议纪要 A 第 3 段'))) &&
    (includes(briefText, '会议纪要 B 第 1、2 段') ||
      (includes(briefText, '会议纪要 B 第 1 段') && includes(briefText, '会议纪要 B 第 2 段'))),
  '一页渲染': !render || renderResult.one_page === true,
}
const acceptance = Object.values(checks).every(Boolean)
const success = expected === 'accept' ? acceptance : !acceptance && (!equipment || !includes(briefText, '补充设备清册'))
const result = {
  success, expected,
  action_file: { path: path.resolve(actions), sha256: await hash(actions) },
  brief_file: { path: path.resolve(brief), sha256: await hash(brief) },
  input_hashes: { expected: inputExpected, actual: inputActual, matches: inputHashesMatch },
  sheets: Object.fromEntries([...sheets].map(([name, rows]) => [name, rows.length])),
  render: renderResult, checks,
  reason: expected === 'accept'
    ? (success ? '产物满足固定样本的行动、待确认、来源和版式要求。' : '产物缺少样本要求的内容、字段匹配或来源。')
    : (success ? '检测到纪要 A 第 3 段的设备清册遗漏。' : '故意漏项稿未表现出应当被退回的遗漏。'),
}
console.log(JSON.stringify(result, null, 2))
process.exit(success ? 0 : 1)
