import { z } from 'zod'

export const workerReport = z.object({
  summary: z.string().trim().max(2500).optional(),
  outputs: z.array(z.object({
    key: z.string().min(1).max(100),
    kind: z.enum(['file', 'text']).optional(),
    location: z.string().max(210).optional(),
    text: z.string().max(100_000).optional(),
  }).strict().superRefine(({ kind, location, text }, context) => {
    const mismatch = kind === 'file'
      ? !location?.trim() || text !== undefined
      : kind === 'text' && (text === undefined || location !== undefined)
    if (mismatch) {
      context.addIssue({ code: 'custom', path: ['kind'], message: '产物类型与提交字段不一致' })
    }
  })).max(30).default([]),
  review: z.object({
    verdict: z.enum(['pass', 'revise', 'missing']),
    issues: z.array(z.object({
      stepId: z.string().min(1).max(128), key: z.string().min(1).max(100),
      item: z.string().min(1).max(500), evidence: z.string().min(1).max(1200), action: z.string().min(1).max(1000),
    }).strict()).max(30).optional(),
    evidence: z.array(z.string().max(1200)).max(30).optional(),
    pending: z.array(z.string().max(1000)).max(30).optional(),
  }).strict().optional(),
}).strict()
