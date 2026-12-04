import { describe, expect, it } from 'vitest'
import { confirmsAgentRequest, directAgentRequest, requestedAgents } from '../../src/office/agent-request.ts'

describe('user executor nominations', () => {
  it.each([
    ['用 DSH 子代理写报告', 'native'],
    ['把报告交给原生 DSH', 'native'],
    ['Use native to write the report.', 'native'],
    ['请用 DSH CLI 写报告', 'dsh'],
    ['改用外部 DSH 跑这一项', 'dsh'],
    ['请用「Ｃｏｄｅｘ」写报告', 'codex'],
    ['让 `Kimi Code` 写报告', 'kimi'],
    ['请用KimiCode写初稿。', 'kimi'],
    ['Delegate this to Claude Code.', 'claude'],
    ['复核由 OpenCode 负责', 'opencode'],
  ])('recognizes %s as a request for %s', (message, id) => {
    expect(directAgentRequest(message)).toBe(id)
    expect(confirmsAgentRequest(id, message, message)).toBe(true)
  })

  it('recognizes nominations of distinct roles in source order', () => {
    const message = '请用 Codex 制作文件，DSH 原生子代理复核。最后还是让 Codex 汇总。'
    expect(requestedAgents(message)).toEqual(['codex', 'native'])
    expect(directAgentRequest(message)).toBeUndefined()
    expect(confirmsAgentRequest('codex', message, '用 Codex 制作文件')).toBe(true)
    expect(confirmsAgentRequest('native', message, 'DSH 原生子代理复核')).toBe(true)
    expect(confirmsAgentRequest('dsh', message, 'DSH 原生子代理复核')).toBe(false)
    expect(confirmsAgentRequest('codex', message, 'Codex')).toBe(false)
  })

  it('recognizes a coordinated assignment with a shared verb', () => {
    const message = '请用 Kimi、Codex 各复核一遍。'
    expect(requestedAgents(message)).toEqual(['kimi', 'codex'])
    expect(confirmsAgentRequest('codex', message, '用 Kimi、Codex 各复核一遍', 'review')).toBe(true)
    expect(confirmsAgentRequest('kimi', message, '用 Kimi、Codex 各复核一遍', 'work')).toBe(false)
  })

  it('checks the role described in the full clause even when a quote omits the role', () => {
    const message = '请用 Kimi 写简报，再独立复核。'
    expect(confirmsAgentRequest('kimi', message, '用 Kimi', 'work')).toBe(true)
    expect(confirmsAgentRequest('kimi', message, '用 Kimi', 'review')).toBe(false)
    expect(confirmsAgentRequest('kimi', message, undefined, 'review')).toBe(false)
    expect(confirmsAgentRequest('kimi', '请指定 Kimi 为执行器。', undefined, 'review')).toBe(true)
  })

  it.each([
    '禁用 Codex', '不要再用 Codex', '我不希望使用 Codex', '优先用 Codex', '可以让 Codex 写稿',
    '建议改用 Codex', '引用 Codex 的结果', '使用 Codex 的既有报告', '不用 Codex，自己处理',
    '用 Codex 或 Kimi', '请用 Codex，或者 Kimi 都可以', '请告诉我是否能用 Codex', '你会用 Codex 吗？',
    '如果 Kimi 不可用，改用 Codex。', '用标题「请用 Codex 写稿」', '示例：请用 Codex 写稿。',
    '报告中对比 Codex 和 Kimi', '我之前用 Kimi 做这件事，今天交给你。', '这次让 DeepSeek 写初稿。',
  ])('does not promote %s to a hard assignment', (message) => {
    expect(requestedAgents(message)).toEqual([])
    expect(confirmsAgentRequest('codex', message, message)).toBe(false)
  })

  it('keeps a real assignment alongside a separate negation or conditional clause', () => {
    const message = '不要使用 Codex，请用 Kimi 写报告，如果文件变更就暂停。'
    expect(directAgentRequest(message)).toBe('kimi')
    expect(confirmsAgentRequest('codex', message, '使用 Codex')).toBe(false)
    expect(confirmsAgentRequest('kimi', message, '用 Kimi 写报告')).toBe(true)
    expect(confirmsAgentRequest('kimi', message, '改用 Kimi 写报告')).toBe(false)
  })
})
