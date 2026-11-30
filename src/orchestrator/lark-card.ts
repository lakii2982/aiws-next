/** Feishu interactive-card channel over the lark CLI (send first, patch when supported). */
import type { Commands } from '../infra/commands.ts'
import type { CardChannel } from '../experience/contracts.ts'

export class LarkCardChannel implements CardChannel {
  constructor(private readonly commands: Commands, private readonly botId?: string) {}

  private cli(): Commands { return this.commands.withFeishuBot(this.botId) }

  async sendCard(chatId: string, card: Record<string, unknown>): Promise<{ platformMessageId?: string }> {
    try {
      const raw = await this.cli().lark(['im', '+messages-create', '--chat-id', chatId, '--msg-type', 'interactive', '--content', JSON.stringify(card)])
      return { platformMessageId: extractMessageId(raw) }
    } catch {
      return {}
    }
  }

  async patchCard(messageId: string, card: Record<string, unknown>): Promise<{ ok: boolean; permanent?: boolean }> {
    try {
      await this.cli().lark(['im', '+messages-update', '--message-id', messageId, '--msg-type', 'interactive', '--content', JSON.stringify(card)])
      return { ok: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const permanent = /withdrawn|not found|2300\d\d/i.test(message)
      return { ok: false, permanent }
    }
  }
}

/** Best-effort extraction of the platform message id from CLI output. */
function extractMessageId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  try {
    const parsed = JSON.parse(raw) as { data?: { message_id?: string }; message_id?: string }
    return parsed?.data?.message_id ?? parsed?.message_id
  } catch {
    const match = /(om_[A-Za-z0-9]+)/.exec(raw)
    return match?.[1]
  }
}
