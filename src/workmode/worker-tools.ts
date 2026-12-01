/** Narrow file tools for a DSH child doing one local-work attempt. */
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, rename, realpath, writeFile, unlink } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { workTool as tool, type WorkTool as Tool } from './tool.ts'
import type { StandardWorkspace } from './aiws.ts'

const name = z.string().trim().min(1).max(240)
const outputName = name.refine(value => /^[\p{L}\p{N}][\p{L}\p{N} _.（）()-]*\.(md|txt|csv|json)$/iu.test(value), '输出文件必须是 .md、.txt、.csv 或 .json')
const content = z.string().max(2_000_000)

function digest(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex') }
function safePart(value: string): void {
  if (!value || isAbsolute(value) || value.split(/[\\/]/).some(part => !part || part === '.' || part === '..')) throw new Error('路径必须是当前尝试目录内的相对路径')
}
async function rootOf(cwd: string): Promise<string> {
  const root = await realpath(cwd)
  for (const dir of ['inputs', 'outputs']) {
    const at = join(root, dir)
    await mkdir(at, { recursive: true, mode: 0o700 })
    if ((await lstat(at)).isSymbolicLink()) throw new Error(`尝试目录 ${dir} 不能是符号链接`)
  }
  return root
}
async function located(root: string, area: 'inputs' | 'outputs', item: string, mayCreate = false): Promise<string> {
  safePart(item)
  const candidate = resolve(root, area, item)
  const base = resolve(root, area) + '/'
  if (!candidate.startsWith(base)) throw new Error('路径越出本次尝试目录')
  const parent = resolve(candidate, '..')
  if (mayCreate) await mkdir(parent, { recursive: true, mode: 0o700 })
  const check = relative(root, candidate)
  if (check.startsWith('..') || isAbsolute(check)) throw new Error('路径越出本次尝试目录')
  let cursor = join(root, area)
  for (const part of item.split(/[\\/]/)) {
    cursor = join(cursor, part)
    try { if ((await lstat(cursor)).isSymbolicLink()) throw new Error('不允许符号链接') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  return candidate
}
async function files(root: string, area: 'inputs' | 'outputs', prefix = ''): Promise<string[]> {
  const at = join(root, area, prefix)
  const entries = await readdir(at, { withFileTypes: true })
  const result: string[] = []
  for (const entry of entries) {
    const ref = prefix ? join(prefix, entry.name) : entry.name
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) result.push(...await files(root, area, ref))
    else if (entry.isFile()) result.push(ref.split('\\').join('/'))
  }
  return result.sort()
}

/**
 * The only file surface a DSH worker gets. `workspace` supplies the canonical Office
 * text extractor, so a hash and its readback always describe the same bytes.
 */
export function boundedWorkerTools(workspace: StandardWorkspace, cwd: string): Tool[] {
  return [
    tool({
      name: 'work_list_input',
      description: '列出本次尝试目录 inputs/ 中可读取的原始材料。不能读取其他任务或机器路径。',
      schema: z.object({}).strict(),
      execute: async () => ({ files: await files(await rootOf(cwd), 'inputs') }),
    }),
    tool({
      name: 'work_read_input',
      description: '读取本次尝试 inputs/ 中一个文件，返回同一字节的 SHA-256 与正文或 Office 提取文本。',
      schema: z.object({ name }).strict(),
      execute: async args => {
        const root = await rootOf(cwd)
        await located(root, 'inputs', args.name)
        const extracted = await workspace.readArtifact(join(root, 'inputs'), args.name)
        return { name: args.name, sha256: extracted.sha256, text: extracted.text, truncated: extracted.truncated }
      },
    }),
    tool({
      name: 'work_read_output',
      description: '读取本次尝试 outputs/ 中已提交的文本产物，返回同一字节的 SHA-256 与正文。',
      schema: z.object({ name }).strict(),
      execute: async args => {
        const root = await rootOf(cwd)
        await located(root, 'outputs', args.name)
        const extracted = await workspace.readArtifact(join(root, 'outputs'), args.name)
        return { name: args.name, sha256: extracted.sha256, text: extracted.text, truncated: extracted.truncated }
      },
    }),
    tool({
      name: 'work_submit',
      description: '写入本次尝试 outputs/ 的一个受限文本产物。可用同名覆盖上一版普通文件，不能写入任意路径。',
      schema: z.object({ name: outputName, content }).strict(),
      execute: async args => {
        // Execute may also be invoked directly by an adapter, so do not rely on
        // the DSH schema layer to enforce the write allow-list.
        const output = outputName.parse(args.name)
        const body = content.parse(args.content)
        const root = await rootOf(cwd); const path = await located(root, 'outputs', output, true)
        try { if ((await lstat(path)).isSymbolicLink()) throw new Error('不能覆盖符号链接') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
        const bytes = Buffer.from(body)
        const temp = join(root, 'outputs', '.writing-' + randomUUID())
        try {
          await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 })
          await rename(temp, path)
        } finally { await unlink(temp).catch(() => {}) }
        return { name: basename(path), ref: `outputs/${output}`, sha256: digest(bytes), bytes: bytes.length }
      },
    }),
  ]
}
