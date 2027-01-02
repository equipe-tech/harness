import { expect, test } from 'bun:test'

import type { CaptainRole } from '@harness/contracts/captain'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, Layer, Result } from 'effect'

import {
  agentLoopLayer,
  answer,
  calls,
  exec,
  overflow,
  scriptedProvider,
  stop,
  stubModel,
  thread,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { captainInstructions } from './captain-role.ts'
import { StandingOrders } from './standing-orders.ts'
import { TaskDelegation } from './task-delegation.ts'
import { ThreadStoreError } from './thread-store-error.ts'
import { ThreadStore } from './thread-store.ts'

const orders = 'The reviewer uses the other model.'

const ordersSection = `

# Standing orders
The user saved these orders for this project. They have the rank of project instructions. They authorize no merge, deploy or publication.

The reviewer uses the other model.`

const converse = (
  provider: ReturnType<typeof scriptedProvider>,
  inputs: ReadonlyArray<string>,
  forRun: StandingOrders['Service']['forRun'],
  captain?: CaptainRole,
) =>
  Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore

    const results = yield* Effect.forEach(inputs, (input) =>
      loop.submit(thread, input, 'Interrupt').pipe(Effect.andThen(loop.run(thread)), Effect.result),
    )

    return { result: results.at(-1), events: yield* store.read(thread) }
  }).pipe(
    Effect.provide(
      agentLoopLayer({
        provider: provider.layer,
        settings: {
          model: 'stub',
          thinking: 'low',
          speed: 'fast',
          systemPrompt: 'Fixture prompt',
          captain,
        },
      }).pipe(Layer.provide([TaskDelegation.layer(), Layer.succeed(StandingOrders, { forRun })])),
    ),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const prefixed = ({ requests }: ReturnType<typeof scriptedProvider>, count: number) =>
  requests.slice(0, count).every(({ messages }, index) => {
    const next = requests[index + 1]?.messages ?? []

    return Bun.deepEquals(next.slice(0, messages.length), [...messages])
  })

const compactions = (events: Awaited<ReturnType<typeof converse>>['events']) =>
  events.flatMap((event) => (event._tag === 'HistoryCompacted' ? [event.reason] : []))

test('adds nothing without a role and orders, and only the orders without a role', () => {
  expect(captainInstructions(undefined, undefined)).toBe('')
  expect(captainInstructions(undefined, '')).toBe('')
  expect(captainInstructions(undefined, ' \n')).toBe('')
  expect(captainInstructions(undefined, orders)).toBe(ordersSection)
})

test.each([
  ['Appointed', '# Captain', '# Former captain'],
  ['Former', '# Former captain', '# Captain'],
] as const)('puts the note of the role %s before the orders', (role, heading, other) => {
  const text = captainInstructions(role, orders)

  expect(text.startsWith(`\n\n${heading}\n`)).toBe(true)
  expect(text.endsWith(ordersSection)).toBe(true)
  expect(text).not.toContain(`${other}\n`)
  expect(captainInstructions(role, undefined)).toBe(text.slice(0, -ordersSection.length))
})

test('every request of a captain has the same prompt, also after a compaction', async () => {
  const read: Array<readonly [ThreadId, RunId]> = []

  const provider = scriptedProvider(
    [
      calls(() => exec('one', '1')),
      answer('x'.repeat(40_000)),
      answer('second'),
      overflow,
      stop,
      stop,
    ],
    [{ ...stubModel, contextWindow: 64_000 }],
  )

  const { events } = await converse(
    provider,
    ['Plan it.', 'Go on.', 'And now?', 'Finish.'],
    (threadId, runId) =>
      Effect.sync(() => {
        read.push([threadId, runId])

        return orders
      }),
    'Appointed',
  )

  expect(compactions(events)).toEqual(['Overflow'])
  expect(provider.requests).toHaveLength(6)
  expect(read).toEqual(provider.requests.map(({ runId }) => [thread, runId]))

  const { systemPrompt } = provider.requestAt(0)

  expect(systemPrompt).toMatch(/^Fixture prompt\n\n# Captain\n/u)
  expect(systemPrompt.endsWith(ordersSection)).toBe(true)
  expect(new Set(provider.requests.map((request) => request.systemPrompt)).size).toBe(1)
  expect(new Set(provider.requests.map(({ tools }) => JSON.stringify(tools))).size).toBe(1)
  expect(prefixed(provider, 3)).toBe(true)
})

test.each([
  ['with', 'x'.repeat(8000), 'Trigger'],
  ['without', undefined, ''],
] as const)('plans a compaction from a prompt %s orders', async (_name, text, expected) => {
  const provider = scriptedProvider(
    [answer('y'.repeat(6000)), answer('short'), stop],
    [{ ...stubModel, contextWindow: 5500 }],
  )

  const { events } = await converse(provider, ['one', 'two', 'three'], () => Effect.succeed(text))

  expect(compactions(events).join(' ')).toBe(expected)
})

test('a run whose orders cannot be read fails and keeps the input, without a request', async () => {
  const provider = scriptedProvider([stop])

  const { result, events } = await converse(provider, ['Plan it.'], () =>
    Effect.fail(new ThreadStoreError({ operation: 'read', cause: 'busy' })),
  )

  expect(result && Result.isFailure(result) && result.failure).toMatchObject({
    _tag: 'ThreadStoreError',
    operation: 'read',
  })

  expect(provider.requests).toEqual([])
  expect(events.map(({ _tag }) => _tag)).toEqual(['InputQueued'])
})
