import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import type { ModelMessage } from '@harness/agent-loop/thread-projections'
import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, Option } from 'effect'

import { codexLayerBun } from '../src/provider-codex.ts'
import { collect, inputTokens, inventory, report, user } from './probe-responses.ts'

const [mode, model = 'gpt-6-luna'] = process.argv.slice(2)
const usage = 'Usage: bun packages/provider-codex/scripts/side-chat-cache-probe.ts live [model]'

const converse = Effect.gen(function* () {
  const provider = yield* ModelProvider
  const parent = ThreadId.make(crypto.randomUUID())
  const systemPrompt = `Synthetic inventory ${crypto.randomUUID()}\n${inventory(800)}\nAnswer in one word.`

  const send = Effect.fnUntraced(function* (
    label: string,
    messages: ReadonlyArray<ModelMessage>,
    account: ModelRequest['account'],
    scope: Pick<ModelRequest, 'threadId' | 'cacheThread'>,
  ) {
    const responseId = ResponseId.make(crypto.randomUUID())

    const response = yield* collect(provider, {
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
    })

    return {
      label,
      cachedInputTokens: response.end.usage.cacheRead,
      totalInputTokens: inputTokens(response.end),
      account: Option.orElse(account, () => response.account),
      messages: [
        ...messages,
        { _tag: 'ModelResponse', responseId, items: response.items } as const,
      ],
    }
  })

  const first = yield* send('parent first request', [user('Say ready.')], Option.none(), {
    threadId: parent,
  })

  const followUp = yield* send(
    'parent follow-up',
    [...first.messages, user('Say steady.')],
    first.account,
    { threadId: parent },
  )

  const inherited: ReadonlyArray<ModelMessage> = [
    ...followUp.messages,
    {
      _tag: 'RunNote',
      text: 'You are in a side chat. The conversation above belongs to its parent.',
    },
  ]

  const shared = yield* send(
    'side chat with the shared scope',
    [...inherited, user('Say go.')],
    first.account,
    { threadId: ThreadId.make(crypto.randomUUID()), cacheThread: parent },
  )

  const separate = yield* send(
    'side chat with its own scope',
    [...inherited, user('Say stop.')],
    first.account,
    { threadId: ThreadId.make(crypto.randomUUID()) },
  )

  return [first, followUp, shared, separate].map(
    ({ label, cachedInputTokens, totalInputTokens }) => ({
      label,
      cachedInputTokens,
      totalInputTokens,
    }),
  )
})

const measure = Effect.gen(function* () {
  for (const row of yield* converse.pipe(Effect.provide(codexLayerBun))) {
    report('cache', { model, ...row })
  }
})

const outcome = await Effect.runPromise(
  (mode === 'live' ? measure : Effect.fail(usage)).pipe(Effect.timeout('3 minutes'), Effect.result),
)

if (outcome._tag === 'Failure') {
  const { failure } = outcome

  process.stderr.write(
    `${typeof failure === 'string' ? failure : 'reason' in failure ? String(failure.reason) : failure._tag}\n`,
  )

  process.exitCode = 1
}
