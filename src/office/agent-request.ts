// The controller interprets which step a user is assigning. These checks ground
// the assignment in an actionable clause of the user's own message.
const agentName = String.raw`原生\s*(?:DSH|会话|子代理|执行者)|DSH\s*(?:原生(?:会话|子代理)?|子代理|CLI)|外部\s*DSH|external\s+DSH|\bnative(?:\s+DSH)?\b|\b(?:kimi(?:[ -]*code)?|codex|claude(?:[ -]*code)?|opencode|antigravity|gemini)\b`
const exactAgentName = new RegExp(`^(?:${agentName})$`, 'iu')
const precedingAgents = new RegExp(String.raw`(?:(?:${agentName})\s*[、与和及]\s*)+$`, 'iu')
const actionBefore = /(?:交给|派给|指派给?|委派给?|改派(?:给|到)?|指定|改用|改成|换用|换成|换|调用|使用|用|让|由|找|请|\buse|\blet|\bhave|\b(?:assign|delegate)(?:\s+(?:this|it|the task))?\s+to)$/iu
const actionAfter = /^(?:(?:请|来|先|各自?|分别)?(?:负责|执笔|写|撰写|制作|做|跑|处理|整理|收集|汇总|分析|核对|审(?:核|阅|校)|复核|校对|检查|读取|生成|执行)|(?:please\s+)?(?:write|prepare|review|analyze|process|run)\b)/iu
const weakAssignment = /(?:不(?:要|必|想|希望|允许|建议|需要|可以|能|准|是|再)?(?:再)?|没必要|无须|无需|禁(?:止)?|别(?:再)?|勿|避免|拒绝|慎|启|引|试着|试试|考虑|可以|优先|建议|或(?:者|是|许)?|也可以|之前|此前|先前|曾经?|上次|原来|本来|过去|昨天|\b(?:can|could|may|consider|don't|do not|never|prefer|or|previously))\s*$/iu
const condition = /^(?:如果|假如|假设|要是|倘若|若|例如|举例|比如|是否|示例\s*:|\b(?:if|unless|for example|such as)\b|\bexample\s*:)/iu
const alternative = /^(?:或者?|或是|还是|\bor\b)/iu
const workAction = /撰写|编写|起草|写(?:稿|初稿|报告|简报|文案|材料|文件|正文|[。！!]|$)|制作|制表|出稿|整理|收集|汇总|分析|执行(?![者人器])|\b(?:write|prepare|analyze|produce|draft)\b/iu
const reviewAction = /复核|审(?:核|阅|校)|评审|校对|验收|\b(?:review|audit|proofread)\b/iu

type AgentRole = 'work' | 'review'
interface Nomination { id: string; start: number; end: number; role?: AgentRole }

function maskQuotedContent(text: string) {
  return text.replace(/```[\s\S]*?```|`[^`\n]*`|「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|《[^》]*》|"[^"\n]*"|(?<!\w)'[^'\n]*'(?!\w)/gu, (quoted) => {
    const words = quoted.slice(1, -1)
    return exactAgentName.test(words.trim()) ? ` ${words} ` : ' '.repeat(quoted.length)
  })
}

function agentId(name: string) {
  if (/原生|子代理|\bnative\b/iu.test(name)) return 'native'
  if (/\bdsh\b/iu.test(name)) return 'dsh'
  return name.toLowerCase().replace(/^(kimi|claude)[ -]*code$/u, '$1')
}

function nominations(clause: string, offset: number): Nomination[] {
  const found: Nomination[] = []
  const work = workAction.test(clause)
  const review = reviewAction.test(clause)
  const role = work === review ? undefined : work ? 'work' : 'review'
  for (const match of clause.matchAll(new RegExp(agentName, 'giu'))) {
    const name = match[0]
    const index = match.index
    const trailing = clause.slice(index + name.length)
    const after = trailing.trimStart()
    const before = clause.slice(0, index).trimEnd()
    const preceding = precedingAgents.exec(before)
    const instruction = preceding ? before.slice(0, preceding.index).trimEnd() : before
    const action = actionBefore.exec(instruction)
    const directAction = actionAfter.exec(after)
    if ((!action && !directAction) || alternative.test(after) || /^(?:的|以外|之外|除外)/u.test(after)) continue
    if (!action && /^(?:能力|速度|效果|水平|过|了|过往|的)/u.test(after.slice(directAction![0].length))) continue
    const prefix = action ? instruction.slice(0, action.index) : instruction
    if (weakAssignment.test(prefix) || /(?:是否|可否|能否|能不能|可不可以)(?:继续|先|再|能|可以)?\s*$/u.test(prefix)) continue
    found.push({
      id: agentId(name),
      start: offset + (action?.index ?? index),
      end: offset + (action ? index + name.length : clause.length - after.length + directAction![0].length),
      role,
    })
  }
  return found
}

function sourceNominations(text: string): Nomination[] {
  const masked = maskQuotedContent(text).replace(/\.(?=\s|$)/gu, '。')
  const found: Nomination[] = []
  for (const sentence of masked.matchAll(/[^。！？!?；;\n]+[。！？!?；;]?/gu)) {
    if (/[？?]$/u.test(sentence[0])) continue
    const clauses = [...sentence[0].matchAll(/[^，,]+/gu)]
    for (const [index, clause] of clauses.entries()) {
      const words = clause[0].trim()
      if (condition.test(words)) break
      if (alternative.test(words) || alternative.test(clauses[index + 1]?.[0].trim() ?? '')
        || /(?:吗|么|怎么样|如何|可否|能否|是不是)(?:[。！!]\s*)?$/u.test(words)) continue
      found.push(...nominations(clause[0], sentence.index + clause.index))
    }
  }
  return found
}

/** Returns actionable nominations in source order, including compound plans. */
export function requestedAgents(text: string): string[] {
  return [...new Set(sourceNominations(text.normalize('NFKC')).map(nomination => nomination.id))]
}

export function directAgentRequest(text: string): string | undefined {
  const ids = requestedAgents(text)
  return ids.length === 1 ? ids[0] : undefined
}

export function confirmsAgentRequest(id: string, text: string, quote?: string, role?: AgentRole): boolean {
  const source = text.normalize('NFKC')
  const nominated = sourceNominations(source)
  const matching = nominated.filter(nomination => nomination.id === id && (!role || !nomination.role || role === nomination.role))
  if (!quote) return matching.length > 0 && nominated.every(nomination => nomination.id === id)
  const evidence = quote.normalize('NFKC').trim()
  if (!evidence) return false
  for (let index = source.indexOf(evidence); index !== -1; index = source.indexOf(evidence, index + 1)) {
    if (matching.some(({ start, end }) => index <= start && end <= index + evidence.length)) return true
  }
  return false
}
