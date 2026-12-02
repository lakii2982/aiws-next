import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { LocalAgents } from './agents.tsx'
import { installOfficePaste } from './paste.ts'
import { TaskFlow } from './task-flow.tsx'
import { OfficePlanCard, type PlanCardInjected } from './plan-card.tsx'

export const inject = ['slots', 'connection', 'uiWorkspace', 'sessions', 'uiConversation']

export function apply(ctx: Context & { connection: ConnectionHandle; sessions: ISessions }): void {
  const desktop = (globalThis as { __DSH_HOST_PATHS__?: { pathFor(file: File): string } }).__DSH_HOST_PATHS__
  if (desktop) ctx.effect(() => installOfficePaste(document, id =>
    ctx.sessions.binding(id as SessionId)?.session.projections.faceOf('agentPreset').getSnapshot() === 'aiws-next-work-controller',
  file => desktop.pathFor(file)))
  ctx.slots.inject('conversation.view', () => ctx.slots.register({
    name: 'conversation.view', id: 'aiws-office-task-flow', order: 50, label: '任务流程图',
    inject: (sessionId: string) => ({ officeSessionId: sessionId }),
  }, ({ officeSessionId }: { officeSessionId: string }) => <TaskFlow connection={ctx.connection} sessionId={officeSessionId} />))
  ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
    name: 'conversation.chat.turnTail', id: 'aiws-office-saved-plan', order: 50,
    inject: (sessionId: string): PlanCardInjected => {
      const binding = ctx.sessions.binding(sessionId as SessionId)
      if (binding === undefined) throw new Error(`aiws-office: unknown session "${sessionId}"`)
      const chat = ctx.uiConversation.binding(binding).target('chat')
      return { keyedHooks: { workPlans: turn => {
        const snapshot = chat.getSnapshot()
        if (snapshot === undefined) throw new Error('aiws-office: Chat target is unavailable')
        return snapshot.nodes.turnDataSource(Number(turn), 'tool-call')
      } } }
    },
  }, OfficePlanCard))
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'aiws-office-agents', order: 90, label: '本地代理',
  }, () => <LocalAgents connection={ctx.connection}
    onStartWork={() => { ctx.uiWorkspace.startSession(undefined, { agentPreset: 'aiws-next-work-controller' }) }} />))
}
