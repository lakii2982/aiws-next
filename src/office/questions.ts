import { z } from 'zod'
import type { CoreProject } from './core.ts'
import type { HumanMessage, PendingIntake } from './ledger.ts'

const text = z.string().trim().min(1)
const unique = (values: string[]) => new Set(values).size === values.length
export const questionBatch = z.object({
  questions: z.array(z.object({
    id: text, question: text, multi_select: z.boolean().optional(),
    options: z.array(z.object({ label: text })).min(1, '每个问题都需要提供与当前交办相关的选择按钮。')
      .refine(options => unique(options.map(o => o.label)), '同一问题的按钮需要能区分不同选择。'),
  })).min(1).refine(items => unique(items.map(q => q.id)), '每个问题需要独立的 id。'),
})
export const answerBatch = z.object({ answers: z.array(z.object({ id: text, selected: z.array(text), custom: text.optional() })) })

export function rankProjects(projects: CoreProject[], original: HumanMessage) {
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase()
  const context = normalize([original.text, ...original.attachments.map(part => part.attachment.name ?? '')].join('\n'))
  function score(project: CoreProject) {
    const name = normalize(project.name)
    const terms = name.match(/[a-z0-9]+|[\p{Script=Han}]+/gu) ?? []
    const keywords = new Set(terms.flatMap(term => term.match(/^\p{Script=Han}/u) && term.length > 2
      ? [term, ...Array.from({ length: term.length - 1 }, (_, i) => term.slice(i, i + 2))] : [term]))
    return (context.includes(normalize(project.id)) ? 2000 : 0) + (context.includes(name) ? 1000 : 0)
      + [...keywords].reduce((sum, word) => sum + (context.includes(word) ? word.length : 0), 0)
  }
  return projects.map(project => ({ project, score: score(project) }))
    .sort((a, b) => b.score - a.score).map(({ project: { id, name } }) => ({ id, name }))
}

const pageSize = 5
export const moreProjects = '查看下一组项目'
export const firstProjects = '返回第一组项目'
export const projectLabel = (project: { id: string; name: string }) => project.name + '（' + project.id + '）'

export function projectQuestion(pending: PendingIntake) {
  const offset = pending.projectOffset ?? 0
  const projects = pending.projects.slice(offset, offset + pageSize)
  const options = projects.map(p => ({ label: projectLabel(p) }))
  if (offset + projects.length < pending.projects.length) options.push({ label: moreProjects })
  else if (offset > 0) options.push({ label: firstProjects })
  return { id: 'project', header: '项目归属', question: '这项交办要放在哪个项目？', options }
}

export function nextProjectOffset(pending: PendingIntake, label: string) {
  return label === moreProjects ? (pending.projectOffset ?? 0) + pageSize : 0
}

export const controlLabels = { continue: '按当前计划执行', pause: '暂停任务', stop: '终止任务' } as const
