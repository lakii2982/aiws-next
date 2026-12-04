import { z } from 'zod'

const stepOutputKey = z.string().trim().regex(/^[a-zA-Z][\w-]{0,60}$/u)
const checkpointText = z.string().trim().min(1).max(1000)

export const workCheckpoint = z.object({
  eventId: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u),
  baseWorkVersionId: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
  output: z.union([
    z.object({ key: stepOutputKey, location: z.string().trim().min(1).max(210) }).strict(),
    z.object({ key: stepOutputKey, text: z.string().min(1).max(100_000) }).strict(),
  ]),
  covered: z.array(checkpointText).min(1).max(200),
  evidence: z.array(checkpointText).min(1).max(200),
  pending: z.array(checkpointText).max(200).optional(),
  summary: checkpointText.optional(),
  requestHelp: checkpointText.optional(),
}).strict()

const troubleshooting = z.object({
  error: checkpointText, recovery: checkpointText, impact: checkpointText,
}).strict()
export type Troubleshooting = z.infer<typeof troubleshooting>

export const workerReport = z.object({
  troubleshooting: z.array(troubleshooting).min(1).max(20).optional(),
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
  })).default([]),
  review: z.object({
    verdict: z.enum(['pass', 'revise', 'missing']),
    issues: z.array(z.object({
      stepId: z.string().min(1).max(128), key: z.string().min(1).max(100),
      item: z.string().min(1).max(500), evidence: z.string().min(1).max(1200), action: z.string().min(1).max(1000),
    }).strict()).optional(),
    evidence: z.array(z.string().max(1200)).optional(),
    pending: z.array(z.string().max(1000)).optional(),
    coverage: z.array(z.object({
      id: stepOutputKey,
      findings: z.array(z.object({
        versionId: z.string().regex(/^[a-f0-9]{64}$/u), locator: checkpointText,
      }).strict()).max(200),
      gaps: z.array(checkpointText).max(200).optional(),
    }).strict()).max(200).optional(),
  }).strict().optional(),
}).strict()
