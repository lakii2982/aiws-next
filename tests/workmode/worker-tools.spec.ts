import { StandardWorkspace } from '../../src/workmode/aiws.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { boundedWorkerTools } from '../../src/workmode/worker-tools.ts'

const dirs: string[] = []
const make = () => { const cwd = mkdtempSync(join(tmpdir(), 'work-tools-')); dirs.push(cwd); mkdirSync(join(cwd, 'inputs')); writeFileSync(join(cwd, 'inputs', 'source.txt'), '原始材料'); return cwd }
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }) })
const workspace = new StandardWorkspace(tmpdir(),join(tmpdir(),'aiws'))
const get = (tools: ReturnType<typeof boundedWorkerTools>, name: string) => tools.find(item => item.name === name)!

describe('boundedWorkerTools', () => {
  it('reads only attempt inputs and writes a hash-bound text output', async () => {
    const tools = boundedWorkerTools(workspace, make())
    expect(await get(tools, 'work_list_input').execute({}, new AbortController().signal)).toEqual({ files: ['source.txt'] })
    expect(await get(tools, 'work_read_input').execute({ name: 'source.txt' }, new AbortController().signal)).toMatchObject({ text: '原始材料', sha256: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(await get(tools, 'work_submit').execute({ name: 'summary.md', content: '结果' }, new AbortController().signal)).toMatchObject({ ref: 'outputs/summary.md' })
    expect(await get(tools, 'work_read_output').execute({ name: 'summary.md' }, new AbortController().signal)).toMatchObject({ text: '结果' })
  })
  it('refuses paths, unsupported output types, and symbolic links', async () => {
    const cwd = make(); const tools = boundedWorkerTools(workspace, cwd); const signal = new AbortController().signal
    await expect(get(tools, 'work_read_input').execute({ name: '../source.txt' }, signal)).rejects.toThrow('相对路径')
    await expect(get(tools, 'work_submit').execute({ name: 'x.docx', content: 'x' }, signal)).rejects.toThrow()
    mkdirSync(join(cwd, 'outputs'), { recursive: true }); symlinkSync(join(cwd, 'inputs', 'source.txt'), join(cwd, 'outputs', 'link.md'))
    await expect(get(tools, 'work_submit').execute({ name: 'link.md', content: 'x' }, signal)).rejects.toThrow('符号链接')
  })
})
