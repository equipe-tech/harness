import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import type { ModelMessage } from '@harness/agent-loop/thread-projections'
import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem, Option, Stream } from 'effect'
import type { Schema } from 'effect'

import { makeClaudeLayers } from '../src/provider-claude.ts'
import { loopbackClaude, sharedMessages } from './claude-loopback.ts'
import type { Wire } from './claude-loopback.ts'
import { streamReply } from './stream-reply.ts'

const [mode = 'loopback', model = 'claude-haiku-5-5'] = process.argv.slice(2)

const report = (section: string, value: Readonly<Record<string, Schema.Json>>) =>
  Bun.write(Bun.stdout, `${JSON.stringify({ section, ...value })}\n`)

const user = (text: string): ModelMessage => ({
  _tag: 'UserMessage',
  attachments: [],
  mentions: [],
  text,
})

const roleNote: ModelMessage = {
  _tag: 'RunNote',
  text: 'You are in a side chat. The conversation above belongs to its parent.',
}

const inventory = Array.from(
  { length: 700 },
  (_, index) => `Shelf ${index}: item ${17 * index + 11}, quantity ${29 * index + 5}.`,
).join('\n')

const converse = Effect.fnUntraced(function* (onlyOwnScope: boolean) {
  const provider = yield* ModelProvider
  const accounts = yield* provider.accounts?.(model) ?? Effect.succeed([])
  const account = Option.fromUndefinedOr(accounts[0]?.id)
  const parent = ThreadId.make(crypto.randomUUID())
  const systemPrompt = 'Answer in one word.'
  const opening = `Synthetic inventory ${crypto.randomUUID()}\n${inventory}\nSay ready.`

  const send = Effect.fnUntraced(function* (
    label: string,
    messages: ReadonlyArray<ModelMessage>,
    scope: Pick<ModelRequest, 'threadId' | 'cacheThread'>,
  ) {
    const responseId = ResponseId.make(crypto.randomUUID())

    const events = yield* Stream.runCollect(
      provider.stream({
        ...scope,
        runId: RunId.make('side-chat-cache-probe'),
        responseId,
        account,
        systemPrompt,
        model,
        thinking: 'low',
        speed: 'standard',
        tools: [],
        messages,
      }),
    )

    const usage = events.flatMap((event) =>
      event._tag === 'ResponseEnded' ? [event.usage] : [],
    )[0]

    if (!usage) {
      return yield* Effect.fail(`${label} did not finish.`)
    }

    const items = events.flatMap((event) => (event._tag === 'ItemClosed' ? [event.item] : []))

    return {
      label,
      cachedInputTokens: usage.cacheRead,
      totalInputTokens: usage.input + usage.cacheRead + usage.cacheWrite,
      messages: [...messages, { _tag: 'ModelResponse', responseId, items } as const],
    }
  })

  const first = yield* send('parent first request', [user(opening)], { threadId: parent })

  const rows = (sent: ReadonlyArray<Effect.Success<ReturnType<typeof send>>>) =>
    sent.map(({ messages: _messages, ...row }) => row)

  const ownScope = (inherited: ReadonlyArray<ModelMessage>) =>
    send('side chat with its own scope', [...inherited, roleNote, user('Say stop.')], {
      threadId: ThreadId.make(crypto.randomUUID()),
    })

  if (onlyOwnScope) {
    return rows([first, yield* ownScope(first.messages)])
  }

  const followUp = yield* send('parent follow-up', [...first.messages, user('Say steady.')], {
    threadId: parent,
  })

  const shared = yield* send(
    'side chat with the shared scope',
    [...followUp.messages, roleNote, user('Say go.')],
    { threadId: ThreadId.make(crypto.randomUUID()), cacheThread: parent },
  )

  const separate = yield* ownScope(followUp.messages)

  return rows([first, followUp, shared, separate])
})

const reply = (index: number) =>
  streamReply(
    [
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: `Answer ${index}.` },
      },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: 'message_stop' },
    ],
    model,
    `msg_probe_${index}`,
  )

const checkPrefix = Effect.gen(function* () {
  const { requests, layer } = yield* loopbackClaude(reply)

  yield* converse(false).pipe(Effect.provide(layer))

  const [, followUp, shared, separate] = requests

  if (!followUp || !shared || !separate || requests.length !== 4) {
    return yield* Effect.fail(`The loopback server got ${requests.length} requests instead of 4.`)
  }

  const compare = (side: Wire) => ({
    sameSystemAndTools: side.fixed === followUp.fixed,
    sharedMessages: sharedMessages(followUp, side),
  })

  const withSharedScope = compare(shared)

  const parentMessages = followUp.messages.length

  yield* Effect.promise(() =>
    report('prefix', { model, parentMessages, withSharedScope, withOwnScope: compare(separate) }),
  )

  if (!withSharedScope.sameSystemAndTools || withSharedScope.sharedMessages !== parentMessages) {
    return yield* Effect.fail('The side chat does not repeat the prefix of its parent.')
  }
})

const measure = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-claude-probe-' })
  const layers = yield* makeClaudeLayers({ cwd })

  for (const row of yield* converse(mode === 'live-own-scope').pipe(Effect.provide(layers()))) {
    yield* Effect.promise(() => report('cache', { model, ...row }))
  }
})

const outcome = await Effect.runPromise(
  checkPrefix.pipe(
    Effect.andThen(mode.startsWith('live') ? measure : Effect.void),
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeout('3 minutes'),
    Effect.result,
  ),
)

if (outcome._tag === 'Failure') {
  const { failure } = outcome

  process.stderr.write(
    `${typeof failure === 'string' ? failure : 'reason' in failure ? String(failure.reason) : failure._tag}\n`,
  )

  process.exitCode = 1
}
