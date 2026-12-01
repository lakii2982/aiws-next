import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { apply, WORK_CONTROLLER_PRESET } from '../../src/workmode/plugin.ts'
import { StandardWorkspace } from '../../src/workmode/aiws.ts'

/** DSH hosts which predate presentAs() still require JSON-safe values before rendering tool output. */
it('limits the chosen session and returns a lossless JSON plan on the older DSH tool service', async () => {
  const root = mkdtempSync(join(tmpdir(), 'local-controller-'))
  const tools = new Map<string, {parameters: object; execute(input: unknown, execution: {signal: AbortSignal}): Promise<unknown>}>()
  const limit = vi.fn(() => () => {})
  const controller = { id: 'main-session', session: {header: {agentPreset: WORK_CONTROLLER_PRESET}}, ctx: {
    tools: {restrict: limit, guard: () => () => {}, register: (entry: {name: string; parameters: object; execute: never}) => {
      tools.set(entry.name, entry); return () => tools.delete(entry.name)
    }}, systemPrompt: {section: () => () => {}},
  }}
  const ordinary = {id: 'ordinary', session: {header:{agentPreset:'standard'}}}
  const ctx = {get: () => undefined, effect: () => {}, on: () => {}, agents: {list: () => [ordinary,controller]}}
  vi.stubEnv('AIWS_WORKSPACE',join(root,'shell-workspace'))
  vi.stubEnv('AIWS_MCP_LAUNCHER',join(root,'shell-launcher'))
  const launcher=join(root,'aiws-from-profile')
  const opened=vi.spyOn(StandardWorkspace.prototype,'open').mockResolvedValue({jid:'JOB-1',title:'核对会议结论',jobDir:root,projectId:'PRJ-1'})
  try {
    apply(ctx as unknown as Context,{workspaceRoot:root,launcher})
    expect(limit.mock.calls).toEqual([[{allow:[]}]])
    for (const entry of tools.values()) {
      expect(Object.getOwnPropertySymbols(entry.parameters)).toEqual([])
      expect(Object.getOwnPropertyNames(entry.parameters)).toEqual(Object.keys(entry.parameters))
    }
    expect([...tools.keys()]).toContain('work_dispatch')
    expect([...tools.keys()].every(name=>name.startsWith('work_'))).toBe(true)
    const execution={signal: new AbortController().signal}
    await tools.get('work_open')!.execute({jid:'JOB-1',intent:'核对'},execution)
    expect(opened.mock.instances[0]).toMatchObject({root,launcher})
    const view=await tools.get('work_plan')!.execute({jid:'JOB-1',nodes:[{id:'source',title:'核对来源',source:'dsh',agent:'DSH'}]},execution)
    expect(view).toStrictEqual(JSON.parse(JSON.stringify(view)))
    expect(view).toMatchObject({version:1,nodes:[{id:'source',label:'待开始'}]})
  } finally {vi.unstubAllEnvs();vi.restoreAllMocks();rmSync(root,{recursive:true,force:true})}
})
