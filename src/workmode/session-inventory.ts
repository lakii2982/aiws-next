import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, open, readdir, unlink, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { ensureJobDirectory, workPath } from './aiws.ts'

/** Register an immutable inventory of the selected directory's visible top-level files. */
export async function captureCurrentSessionInventory(jobDir: string, cwd: string) {
  if (!isAbsolute(cwd) || !(await lstat(cwd)).isDirectory()) throw new Error('请先选择要盘点的工作目录')
  const entries = (await readdir(cwd,{withFileTypes:true}))
    .filter(entry => !entry.name.startsWith('.') && entry.isFile())
    .sort((a,b) => a.name.localeCompare(b.name,'en'))
  const files: {name:string; bytes:number; modified_at:string}[] = []
  for (const entry of entries.slice(0,200)) {
    let info
    try { info=await lstat(join(cwd,entry.name)) }
    catch (error) { if ((error as NodeJS.ErrnoException).code==='ENOENT') continue; throw error }
    if (info.isFile()) files.push({name:entry.name,bytes:info.size,modified_at:info.mtime.toISOString()})
  }
  const omitted=entries.length-files.length
  const bytes=Buffer.from(JSON.stringify({directory_name:basename(cwd),files,omitted,exclusions:['隐藏项','目录','符号链接']},null,2)+'\n')
  const sha256=createHash('sha256').update(bytes).digest('hex')
  const name='当前目录盘点-'+sha256.slice(0,16)+'.json'
  const dir=await workPath(await ensureJobDirectory(jobDir),'过程材料',true)
  const destination=join(dir,name), temp=join(dir,'.inventory-'+randomUUID())
  await writeFile(temp,bytes,{flag:'wx',mode:0o600})
  let reused=false
  try {
    try { await link(temp,destination) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code!=='EEXIST') throw error
      const file=await open(destination,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
      try {
        const info=await file.stat()
        if (!info.isFile() || info.size!==bytes.length || !(await file.readFile()).equals(bytes)) {
          throw new Error('该版本的盘点清单已被修改')
        }
      } finally { await file.close() }
      reused=true
    }
  } finally { await unlink(temp) }
  return {ref:'过程材料/'+name,sha256,files:files.length,reused,omitted}
}
