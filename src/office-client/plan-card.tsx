import type { ToolChatData } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { OfficeSurface } from './surface.tsx'

export interface PlanCardInjected {
  keyedHooks: {
    /** Completed root tool calls recorded in exactly one chat turn. */
    workPlans: (turn: string) => ObservableSnapshot<readonly ToolChatData[]>
  }
}

/** The exact rendered work_plan output, never a later task snapshot. */
export function planSummaryForTurn(calls: readonly ToolChatData[]): string | undefined {
  for (let index = calls.length - 1; index >= 0; index--) {
    const result = calls[index]!.root
    if (!('kind' in result) || result.name !== 'work_plan' || result.isError) continue
    if (!Array.isArray(result.content)) continue
    const summary = result.content.flatMap(block =>
      block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n').trim()
    // The Host only emits this durable closing line for a plan awaiting human
    // authorization. Active-plan results are ordinary JSON tool output and must
    // never be presented as a permission hold in the transcript.
    if (summary.endsWith('\n状态 · 已展示计划，等待你的明确放行。')) return summary
  }
  return undefined
}

/** Native transcript card for the plan submitted in this exact completed turn. */
export function OfficePlanCard({ turn, useWorkPlans }: PropsRuntime<'conversation.chat.turnTail'> & InjectFace<PlanCardInjected>) {
  const calls = useWorkPlans(String(turn.turn))
  const summary = planSummaryForTurn(calls ?? [])
  if (summary === undefined) return null
  return <OfficeSurface kind="plan-card" aria-label="已保存计划" data-aiws-work-plan>
    <header><strong>已保存计划</strong><span>等待授权后执行</span></header>
    <pre>{summary}</pre>
  </OfficeSurface>
}
