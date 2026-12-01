import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it } from 'vitest'
import { captureCurrentSessionInventory } from '../../src/workmode/session-inventory.ts'

it('captures only top-level regular-file metadata and reuses an unchanged capture', async () => {
  const root = mkdtempSync(join(tmpdir(), 'work-inventory-'))
  const sessionRoot = join(root, 'selected')
  const jobRoot = join(root, 'job')
  await mkdir(join(sessionRoot, 'nested'), {recursive:true})
  await mkdir(jobRoot)
  await writeFile(join(sessionRoot, 'brief.txt'), 'never read')
  await writeFile(join(sessionRoot, '.hidden.txt'), 'excluded')
  await writeFile(join(sessionRoot, 'nested', 'inside.txt'), 'excluded')
  await symlink(join(sessionRoot, 'brief.txt'), join(sessionRoot, 'linked.txt'))
  try {
    const first = await captureCurrentSessionInventory(jobRoot, sessionRoot)
    expect(first).toMatchObject({ref:expect.stringMatching(/^过程材料\/当前目录盘点-[0-9a-f]{16}\.json$/u),files:1,reused:false,omitted:0})
    const material = JSON.parse(await readFile(join(jobRoot, first.ref), 'utf8'))
    expect(material).toMatchObject({directory_name:'selected',files:[{name:'brief.txt',bytes:10}],exclusions:['隐藏项','目录','符号链接']})
    expect(JSON.stringify(material)).not.toContain('never read')
    expect(JSON.stringify(material)).not.toContain(sessionRoot)
    const second = await captureCurrentSessionInventory(jobRoot, sessionRoot)
    expect(second).toMatchObject({...first,reused:true})
    await writeFile(join(sessionRoot,'brief.txt'),'updated sample file')
    const changed=await captureCurrentSessionInventory(jobRoot,sessionRoot)
    expect(changed.ref).not.toBe(first.ref)
    expect(JSON.parse(await readFile(join(jobRoot,first.ref),'utf8'))).toEqual(material)
  } finally { rmSync(root, {recursive:true,force:true}) }
})

it('caps a current-session inventory at 200 regular files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'work-inventory-limit-'))
  const sessionRoot = join(root, 'selected')
  const jobRoot = join(root, 'job')
  await mkdir(sessionRoot); await mkdir(jobRoot)
  await Promise.all(Array.from({length:201}, (_, index) => writeFile(join(sessionRoot, `item-${String(index).padStart(3, '0')}.txt`), 'x')))
  try {
    const result = await captureCurrentSessionInventory(jobRoot, sessionRoot)
    expect(result).toMatchObject({files:200,omitted:1})
  } finally { rmSync(root, {recursive:true,force:true}) }
})
