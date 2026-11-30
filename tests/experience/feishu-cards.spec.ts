import { expect, it } from 'vitest'
import { CliError } from '../../src/infra/commands.ts'
import { FeishuCardChannel, permanentFailure } from '../../src/experience/feishu-cards.ts'

interface FakeRunner {
  calls: string[][]
  lark<T>(args: string[]): Promise<T>
}

function runner(result: unknown = {}, failure?: unknown): FakeRunner {
  const calls: string[][] = []
  return {
    calls,
    async lark<T>(args: string[]): Promise<T> {
      calls.push(args)
      if (failure !== undefined) throw failure
      return result as T
    },
  }
}

const CARD = { schema: '2.0', header: { title: { tag: 'plain_text', content: 'M-04' } } }

it('sends a new interactive card to the chat and returns its platform message id', async () => {
  const fake = runner({ message_id: 'om_new' })
  const channel = new FeishuCardChannel(fake)
  await expect(channel.sendCard('oc_team', CARD)).resolves.toEqual({ platformMessageId: 'om_new' })
  const args = fake.calls[0]!
  expect(args.slice(0, 7)).toEqual(['im', '+messages-send', '--chat-id', 'oc_team', '--msg-type', 'interactive', '--content'])
  expect(JSON.parse(args[7]!)).toEqual(CARD)
})

it('accepts the message id inside a command envelope and tolerates one with no id', async () => {
  await expect(new FeishuCardChannel(runner({ data: { message: { message_id: 'om_nested' } } })).sendCard('oc_team', CARD))
    .resolves.toEqual({ platformMessageId: 'om_nested' })
  await expect(new FeishuCardChannel(runner({ ok: true })).sendCard('oc_team', CARD)).resolves.toEqual({})
  const empty = runner()
  await expect(new FeishuCardChannel(empty).sendCard('', CARD)).resolves.toEqual({})
  expect(empty.calls).toHaveLength(0)
})

it('swallows send failures instead of throwing', async () => {
  await expect(new FeishuCardChannel(runner(undefined, new Error('network down'))).sendCard('oc_team', CARD)).resolves.toEqual({})
  await expect(new FeishuCardChannel(runner(undefined, new CliError('rate limited', 429))).sendCard('oc_team', CARD)).resolves.toEqual({})
})

it('patches an interactive card in place through messages patch', async () => {
  const fake = runner({})
  const channel = new FeishuCardChannel(fake)
  await expect(channel.patchCard('om_1', CARD)).resolves.toEqual({ ok: true })
  const args = fake.calls[0]!
  expect(args.slice(0, 6)).toEqual(['im', 'messages', 'patch', '--message-id', 'om_1', '--data'])
  const body = JSON.parse(args[6]!) as { content: string }
  expect(JSON.parse(body.content)).toEqual(CARD)
})

it('reports transient patch failures as retryable and permanent ones as rebuildable', async () => {
  await expect(new FeishuCardChannel(runner(undefined, new CliError('socket hang up'))).patchCard('om_1', CARD))
    .resolves.toEqual({ ok: false, permanent: false })
  await expect(new FeishuCardChannel(runner(undefined, new CliError('rate limited', 429))).patchCard('om_1', CARD))
    .resolves.toEqual({ ok: false, permanent: false })
  await expect(new FeishuCardChannel(runner(undefined, new CliError('message withdrawn', 230011))).patchCard('om_1', CARD))
    .resolves.toEqual({ ok: false, permanent: true })
  await expect(new FeishuCardChannel(runner(undefined, new CliError('message not found', 230020))).patchCard('om_1', CARD))
    .resolves.toEqual({ ok: false, permanent: true })
  await expect(new FeishuCardChannel(runner(undefined, new CliError('the target is not an interactive card'))).patchCard('om_1', CARD))
    .resolves.toEqual({ ok: false, permanent: true })
  await expect(new FeishuCardChannel(runner(undefined, new CliError('edit count exceeded'))).patchCard('om_1', CARD))
    .resolves.toEqual({ ok: false, permanent: true })
})

it('never throws for a missing message id', async () => {
  const fake = runner()
  await expect(new FeishuCardChannel(fake).patchCard('', CARD)).resolves.toEqual({ ok: false, permanent: false })
  expect(fake.calls).toHaveLength(0)
})

it('pins the managed bot when one is configured', async () => {
  const pinned = runner({ message_id: 'om_bot_b' })
  const calls: string[][] = []
  const base = {
    calls,
    async lark<T>(args: string[]): Promise<T> {
      calls.push(args)
      return {} as T
    },
    withFeishuBot(botId?: string) {
      expect(botId).toBe('bot-b')
      return pinned
    },
  }
  await expect(new FeishuCardChannel(base, 'bot-b').sendCard('oc_team', CARD)).resolves.toEqual({ platformMessageId: 'om_bot_b' })
  expect(calls).toHaveLength(0)
  expect(pinned.calls).toHaveLength(1)
})

it('classifies only Feishu CLI failures, matching the documented permanent set', () => {
  expect(permanentFailure(new Error('not found'))).toBe(false)
  expect(permanentFailure(new CliError('boom', 500))).toBe(false)
  expect(permanentFailure(new CliError('gone', 230011))).toBe(true)
  expect(permanentFailure(new CliError('gone', 230020))).toBe(true)
  expect(permanentFailure(new CliError('unknown 230099', 230099))).toBe(false)
  expect(permanentFailure(new CliError('message not found 230099', 230099))).toBe(true)
})
