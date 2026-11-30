/** Feishu card transport for the experience layer: sends interactive cards and patches them in place (005 §1/§4). */
import { CliError } from '../infra/commands.ts'
import type { CardChannel as CardChannelPort } from './contracts.ts'

/** The slice of `Commands` the channel needs; keeping it structural makes the transport testable without a deployment. */
export interface LarkRunner {
  lark<T>(args: string[], cwd?: string): Promise<T>
}

interface BotPinningRunner extends LarkRunner {
  withFeishuBot(botId?: string): LarkRunner
}

const PERMANENT_CODES = new Set([230011, 230013, 230020, 230021])

/**
 * Sends and patches Feishu Interactive Cards through `lark-cli`:
 * - new card: `im +messages-send --chat-id <chatId> --msg-type interactive --content <card>`
 * - update:   `im messages patch --message-id <messageId> --data '{"content":"<card>"}'`
 *
 * `messages patch` is supported by the installed CLI (write, bot identity), so the channel patches in place. Every failure
 * is swallowed and reported as state; the projector decides whether to retry (transient) or rebuild the card (permanent).
 */
export class FeishuCardChannel implements CardChannelPort {
  constructor(private readonly commands: LarkRunner, private readonly botId?: string) {}

  async sendCard(chatId: string, card: Record<string, unknown>): Promise<{ platformMessageId?: string }> {
    if (!chatId) return {}
    try {
      const result = await this.runner().lark<unknown>([
        'im', '+messages-send', '--chat-id', chatId, '--msg-type', 'interactive', '--content', JSON.stringify(card),
      ])
      const platformMessageId = messageIdOf(result)
      return platformMessageId ? { platformMessageId } : {}
    } catch {
      return {}
    }
  }

  async patchCard(messageId: string, card: Record<string, unknown>): Promise<{ ok: boolean; permanent?: boolean }> {
    if (!messageId) return { ok: false, permanent: false }
    try {
      await this.runner().lark<unknown>([
        'im', 'messages', 'patch', '--message-id', messageId,
        // The API takes `content` as a JSON-serialized string, so the card is stringified twice.
        '--data', JSON.stringify({ content: JSON.stringify(card) }),
      ])
      return { ok: true }
    } catch (error) {
      return { ok: false, permanent: permanentFailure(error) }
    }
  }

  private runner(): LarkRunner {
    const commands = this.commands as Partial<BotPinningRunner>
    if (this.botId && typeof commands.withFeishuBot === 'function') return commands.withFeishuBot(this.botId)
    return this.commands
  }
}

/** Kept as an alias because the contract names the port `CardChannel`. */
export { FeishuCardChannel as CardChannel }

/**
 * Permanent patch failures (005 §4): the message was recalled, the update window/edit count is exhausted, the target is not
 * an interactive card, or the message no longer exists. Everything else (network, 5xx, 429) is transient.
 */
export function permanentFailure(error: unknown): boolean {
  if (!(error instanceof CliError)) return false
  if (error.code !== undefined) {
    if (PERMANENT_CODES.has(error.code)) return true
    if (Math.floor(error.code / 100) === 2300 && /not found|withdrawn|撤回/i.test(error.message)) return true
  }
  return /withdrawn|撤回|not found|not an interactive card|card.*(?:expired|invalid)|edit.*(?:limit|exceed)|时效|超限/i
    .test(error.message)
}

/** Feishu returns the created message id at the top level, sometimes inside `data`/`message`/`result`. */
function messageIdOf(value: unknown): string | undefined {
  if (typeof value === 'string') return /^om_[a-zA-Z0-9_-]+$/.test(value) ? value : undefined
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (typeof record.message_id === 'string' && record.message_id) return record.message_id
  for (const key of ['data', 'message', 'result']) {
    const nested = messageIdOf(record[key])
    if (nested) return nested
  }
  return undefined
}
