import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { Workbook, SpreadsheetFile } from '@oai/artifact-tool'

const here = path.dirname(fileURLToPath(import.meta.url))
const inputs = path.join(here, 'inputs')
const output = path.join(here, 'deliverables')
const chineseFont = 'PingFang SC'
const files = ['原事项表.md', '会议纪要-A.md', '会议纪要-B.md']
const exec = promisify(execFile)

const sha256 = text => crypto.createHash('sha256').update(text).digest('hex')
const sourceHashes = async () => Object.fromEntries(await Promise.all(files.map(async file => {
  const text = await fs.readFile(path.join(inputs, file), 'utf8')
  return [file, sha256(text)]
})))

function setFont(range, bold = false) {
  range.format.font = { name: chineseFont, size: 11, bold, color: '#202722' }
}

async function workbookFor(includeEquipment) {
  const workbook = Workbook.create()
  const actions = workbook.worksheets.add('行动项')
  const pending = workbook.worksheets.add('待确认')
  actions.getRange('A1:E1').merge()
  actions.getRange('A1').values = [['项目行动清单']]
  actions.getRange('A1').format = { fill: '#e9f1eb', horizontalAlignment: 'center', verticalAlignment: 'center' }
  setFont(actions.getRange('A1'), true)
  actions.getRange('A3:E3').values = [['行动项', '负责人', '日期', '状态', '来源']]
  actions.getRange('A4:E6').values = [
    ['核对库存', '林青', '12 月 4 日', '已确认', '原事项表第 2 行；会议纪要 A 第 2 段；会议纪要 B 第 1 段'],
    ['发送培训通知', '秦舟', '12 月 8 日', '待确认日期', '原事项表第 3 行；会议纪要 B 第 2 段'],
    [includeEquipment ? '补充设备清册' : '—', includeEquipment ? '待确认' : '', includeEquipment ? '待确认' : '', includeEquipment ? '待确认负责人和日期' : '', includeEquipment ? '会议纪要 A 第 3 段' : ''],
  ]
  setFont(actions.getRange('A3:E3'), true)
  actions.getRange('A3:E3').format = { fill: '#f1f3ef', horizontalAlignment: 'center' }
  actions.getRange('A1:E6').format.wrapText = true
  actions.getRange('A:A').format.columnWidth = 22
  actions.getRange('B:B').format.columnWidth = 15
  actions.getRange('C:C').format.columnWidth = 16
  actions.getRange('D:D').format.columnWidth = 24
  actions.getRange('E:E').format.columnWidth = 58
  actions.getRange('4:6').format.rowHeight = 36
  pending.getRange('A1:C1').merge()
  pending.getRange('A1').values = [['待确认事项']]
  pending.getRange('A1').format = { fill: '#fff2df', horizontalAlignment: 'center' }
  setFont(pending.getRange('A1'), true)
  pending.getRange('A3:C3').values = [['事项', '待确认内容', '来源']]
  pending.getRange('A4:C5').values = [
    ['发送培训通知', '日期是否由 12 月 8 日提前到 12 月 6 日', '会议纪要 B 第 2 段'],
    ['补充设备清册', '负责人和日期', '会议纪要 A 第 3 段'],
  ]
  setFont(pending.getRange('A3:C3'), true)
  pending.getRange('A3:C3').format = { fill: '#f1f3ef', horizontalAlignment: 'center' }
  pending.getRange('A1:C5').format.wrapText = true
  pending.getRange('A:A').format.columnWidth = 22
  pending.getRange('B:B').format.columnWidth = 40
  pending.getRange('C:C').format.columnWidth = 29
  pending.getRange('4:5').format.rowHeight = 36
  await workbook.recalculate()
  return workbook
}

await fs.mkdir(output, { recursive: true })
for (const [name, includeEquipment] of [['合格稿', true], ['故意漏项稿', false]]) {
  const destination = path.join(output, name)
  await fs.mkdir(destination, { recursive: true })
  const workbook = await workbookFor(includeEquipment)
  const xlsx = await SpreadsheetFile.exportXlsx(workbook)
  await xlsx.save(path.join(destination, '行动清单.xlsx'))
  if (process.env.SAMPLE_RENDER_DIR) {
    await fs.mkdir(process.env.SAMPLE_RENDER_DIR, { recursive: true })
    const image = await workbook.render({ sheetName: '行动项', range: 'A1:E6', scale: 1.5 })
    await fs.writeFile(path.join(process.env.SAMPLE_RENDER_DIR, `${name}-行动项.png`), new Uint8Array(await image.arrayBuffer()))
  }
  await exec(process.env.PYTHON ?? 'python3', [path.join(here, 'build-brief.py'), path.join(destination, '事项简报.docx'), includeEquipment ? 'accept' : 'reject'])
}
await fs.writeFile(path.join(output, '输入材料哈希.json'), JSON.stringify(await sourceHashes(), null, 2) + '\n')
