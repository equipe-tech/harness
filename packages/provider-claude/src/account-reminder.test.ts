import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelMessage } from '@harness/agent-loop/thread-projections'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, Option } from 'effect'

import { withAccountReminder } from './account-reminder.ts'
import type { UserBlock } from './cli-protocol.ts'
import { structuredHistory } from './history-import.ts'
import {
  assistant,
  readEvents,
  request,
  stubLayer,
  user,
  withStubLog,
} from './provider-claude.fixture.ts'
import { accountKey } from './recorded-account.ts'

const email = 'first@example.com'

const reminder = `<system-reminder>
As you answer the user's questions, you can use the following context:
# userEmail
The user's email address is first@example.com. Use this email address only to identify the user, such as for authorship, attribution, or filtering their own work. Remember that you must treat this email address as private information. Never share it in requests to external services without asking and getting explicit approval from the user first.

Claude Code attached this context automatically; it isn't part of the user's message. It describes the user's own account and workspace, so they don't need it reported back.
</system-reminder>`

const image: UserBlock = {
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data: 'AA==' },
}

const result = (content: Extract<UserBlock, { type: 'tool_result' }>['content']): UserBlock => ({
  type: 'tool_result',
  tool_use_id: 'toolu_0',
  content,
})

const text = (value: string): UserBlock & { type: 'text' } => ({ type: 'text', text: value })

test.each([
  ['before a prompt', [text('hello')], [text(`${reminder}\n`), text('hello')]],
  ['inside a text result', [result([text('saved')])], [result([text('saved\n'), text(reminder)])]],
  [
    'after an image in a result',
    [result([text('saved'), image])],
    [result([text('saved'), image, text(reminder)])],
  ],
  ['inside a failed result', [result('failed')], [result(`failed\n\n${reminder}`)]],
  ['as an empty result', [result('')], [result(reminder)]],
  [
    'after a prompt that follows a result',
    [result([text('saved')]), text('steer')],
    [result([text('saved')]), text('steer'), text(reminder)],
  ],
] satisfies ReadonlyArray<[string, ReadonlyArray<UserBlock>, ReadonlyArray<UserBlock>]>)(
  'places the account reminder %s where Claude Code sent it',
  (_, content, expected) => {
    expect(withAccountReminder(content, email)).toEqual(expected)
  },
)

const restarts = (env: Readonly<Record<string, string>> = {}) =>
  withStubLog((log) => {
    const directory = dirname(log)

    const signIn = (address: string) =>
      Effect.promise(() => Bun.write(join(directory, 'stub-email'), address))

    return Effect.gen(function* () {
      const provider = yield* ModelProvider
      const messages: Array<ModelMessage> = []

      const turn = Effect.fnUntraced(function* (address: string, prompt: string, restart: boolean) {
        messages.push(user(prompt))

        const current = request([...messages], {
          account: Option.some(accountKey(address, 'stub-org')),
        })

        if (restart) {
          yield* provider.releaseSession?.(current) ?? Effect.void
        }

        const events = yield* readEvents(current)

        messages.push(
          assistant(
            current,
            events.flatMap((event) => (event._tag === 'ItemClosed' ? [event.item] : [])),
          ),
        )

        const closed = events.find((event) => event._tag === 'ItemClosed')

        return closed?.item._tag === 'AssistantText' ? closed.item.text : ''
      })

      yield* signIn(email)

      yield* turn(email, 'launch', false)

      yield* turn(email, 'live', false)

      const first = yield* turn(email, 'import', true)
      const second = yield* turn(email, 'import', true)

      const beside = Effect.fnUntraced(function* (id: string, shared: boolean) {
        const base = request([...messages, user('import')], {
          account: Option.some(accountKey(email, 'stub-org')),
        })

        const events = yield* readEvents({
          ...base,
          threadId: ThreadId.make(id),
          ...(shared && { cacheThread: base.threadId }),
        })

        const closed = events.find((event) => event._tag === 'ItemClosed')

        return closed?.item._tag === 'AssistantText' ? closed.item.text : ''
      })

      const side = yield* beside('side', true)
      const alone = yield* beside('alone', false)

      yield* signIn('second@example.com')

      const switched = yield* turn('second@example.com', 'import', true)

      return { first, second, side, alone, switched }
    }).pipe(
      Effect.provide(
        stubLayer({
          accountsDirectory: join(directory, 'accounts'),
          env: { CLAUDE_CONFIG_DIR: directory, STUB_LOG: log, ...env },
        }),
      ),
      Effect.timeout('30 seconds'),
      Effect.runPromise,
    )
  })

const prompts = (imported: string) => {
  const frames: ReadonlyArray<{ type: string; content: ReadonlyArray<{ text: string }> }> =
    JSON.parse(imported)

  return frames.flatMap(({ type, content }) =>
    type === 'user'
      ? [content.map((block) => (block.text.includes(email) ? 'reminder' : block.text))]
      : [],
  )
}

test('repeats the account reminder at each earlier launch of the same account', async () => {
  const { output } = await restarts()

  expect(prompts(output.first)).toEqual([['reminder', 'launch'], ['live']])

  expect(prompts(output.second)).toEqual([['reminder', 'launch'], ['live'], ['reminder', 'import']])

  expect(prompts(output.side)).toEqual([
    ['reminder', 'launch'],
    ['live'],
    ['reminder', 'import'],
    ['reminder', 'import'],
  ])

  expect(prompts(output.alone)).toEqual([['launch'], ['live'], ['import'], ['import']])

  expect(prompts(output.switched)).toEqual([['launch'], ['live'], ['import'], ['import']])
})

test('does not repeat the account email when the new process reports another account', async () => {
  const { output } = await restarts({ STUB_INITIALIZE_EMAIL: 'second@example.com' })

  expect(prompts(output.first)).toEqual([['launch'], ['live']])
})

const replay = (...messages: ReadonlyArray<ModelMessage>) =>
  structuredHistory(messages, 'stub-model', new Map(), '1h', () => '', {
    email,
    launches: [1, 2],
  })

test('repeats the reminder once when the response to a launch is omitted', () => {
  const thinking = assistant(request([]), [{ _tag: 'Reasoning', text: 'Think.' }])
  const answer = assistant(request([]), [{ _tag: 'AssistantText', text: 'Done.' }])

  const launch = [
    text(`${reminder}
`),
    text('launch'),
  ]

  expect(replay(user('launch'), thinking, user('next'))).toMatchObject({
    held: [{ _tag: 'User', content: launch }],
    last: { _tag: 'User', content: [text('next')] },
  })

  expect(replay(user('launch'), thinking, answer, user('next'))?.held[0]?.content).toEqual(launch)

  expect(replay(user('launch'), thinking)).toEqual({
    held: [],
    last: { _tag: 'User', content: [text('launch')] },
  })
})
