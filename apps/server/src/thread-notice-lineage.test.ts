import { expect, test } from 'bun:test'

import { executeCoordination } from '@harness/agent-loop/thread-coordination'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect } from 'effect'
import type { Schema } from 'effect'

import { scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { appendEvents, pollUntil, reply, run, startedInput, tagged } from './scenario.test-utils.ts'
import { ended, fromPeer, queuedOutcome } from './thread-requests.events.fixture.ts'
import { names, projectPair, requestServer } from './thread-requests.fixture.ts'

const user = RunId.make('user')
const requested = RunId.make('requested')
const woken = RunId.make('woken')
const incoming = InputId.make('incoming')

const command = (runId: RunId, id: number): ThreadEventData => ({
  _tag: 'CommandSessionOpened',
  runId,
  sessionId: id,
  background: {
    id,
    name: 'Build ' + id,
    command: 'true',
    completion: 'resume',
    status: 'running',
    startedAt: 1,
    lastLine: '',
  },
})

const wokenByOlderBuild: ReadonlyArray<ThreadEventData> = [
  queuedOutcome(ThreadId.make('peer'), 'old', 'Done.'),
  { _tag: 'InputAccepted', inputId: InputId.make('outcome:old'), runId: woken },
]

const olderFollowUp: ReadonlyArray<ThreadEventData> = [
  ...startedInput(InputId.make('start'), user),
  ended(user),
  {
    _tag: 'InputQueued',
    inputId: InputId.make('older'),
    text: '',
    delivery: 'FollowUp',
    continuation: true,
    background: [{ id: 900_001, status: 'completed' }],
    attachments: [],
    mentions: [],
  },
  { _tag: 'InputAccepted', inputId: InputId.make('older'), runId: woken },
]

const probes = (target: ThreadId): ReadonlyArray<readonly [string, Schema.Json]> => [
  ['send_notice', { threads: [target], text: 'Hold.' }],
  ['threads', {}],
  ['message_thread', { thread: target, text: 'Go.' }],
]

const attempt = (
  { coordination }: Effect.Success<ReturnType<typeof requestServer>>,
  source: ThreadId,
  target: ThreadId,
  runId: RunId,
) =>
  Effect.forEach(probes(target), ([name, args]) =>
    executeCoordination(
      coordination,
      { threadId: source, runId, toolCallId: ToolCallId.make(name) },
      name,
      args,
    ).pipe(
      Effect.as('allowed' as const),
      Effect.orElseSucceed(() => 'refused' as const),
    ),
  )

const notices: Array<'allowed' | 'refused'> = ['allowed', 'allowed', 'refused']
const nothing: Array<'allowed' | 'refused'> = ['refused', 'refused', 'refused']

test('a requested run keeps the notice tools through two Continues and a restart', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair

      yield* appendEvents(database, source, [
        ...fromPeer(incoming, requested, target),
        { _tag: 'RunCancelled', runId: requested },
      ])

      for (const id of ['first', 'second']) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const provider = scriptedProvider([reply('Done.')])
            const server = yield* requestServer(database, directory, provider)

            yield* server.execution.submit({
              id: source,
              inputId: InputId.make(id),
              text: '',
              continuation: true,
            })

            const events = yield* pollUntil(
              server.store.read(source),
              (history) =>
                tagged(history, 'RunEnded').length === (id === 'first' ? 1 : 2) &&
                !server.execution.agentBusy(source),
            )

            const { runId } = provider.requestAt(0)

            expect(tagged(events, 'InputQueued').at(-1)).toMatchObject({ mayNotify: true })
            expect(tagged(events, 'InputQueued').at(-1)).not.toHaveProperty('mayCoordinate')
            expect(names(provider.requestAt(0))).toContain('send_notice')
            expect(yield* attempt(server, source, target, runId)).toEqual(notices)
          }),
        )
      }
    }),
  ))

test('a Continue of a run without any scope gets no thread tools', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair

      yield* appendEvents(database, source, [
        ...wokenByOlderBuild,
        { _tag: 'RunCancelled', runId: woken },
      ])

      const provider = scriptedProvider([reply('Done.')])
      const server = yield* requestServer(database, directory, provider)

      yield* server.execution.submit({
        id: source,
        inputId: InputId.make('continue'),
        text: '',
        continuation: true,
      })

      const events = yield* pollUntil(
        server.store.read(source),
        (history) => tagged(history, 'RunEnded').length === 1,
      )

      expect(tagged(events, 'InputQueued').at(-1)).not.toHaveProperty('mayNotify')
      expect(names(provider.requestAt(0))).not.toContain('send_notice')

      expect(yield* attempt(server, source, target, provider.requestAt(0).runId)).toEqual(nothing)
    }),
  ))

test('a follow-up that an older build saved after a user run gets no thread tools', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair

      yield* appendEvents(database, source, olderFollowUp)

      const server = yield* requestServer(database, directory, scriptedProvider([]))

      expect(yield* attempt(server, source, target, woken)).toEqual(nothing)
    }),
  ))

test.each([
  {
    name: 'only requested work keeps the notice tools',
    other: [],
    ends: 2,
    mayNotify: true,
    results: notices,
  },
  {
    name: 'requested work and work without any scope gets none',
    other: [...wokenByOlderBuild, command(woken, 900_002), ended(woken)],
    ends: 3,
    mayNotify: undefined,
    results: nothing,
  },
])('a background follow-up that holds $name', ({ other, ends, mayNotify, results }) =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair

      yield* appendEvents(database, source, [
        ...fromPeer(incoming, requested, target),
        command(requested, 900_001),
        ended(requested),
        ...other,
      ])

      const provider = scriptedProvider([reply('Noted.')])
      const server = yield* requestServer(database, directory, provider)

      const events = yield* pollUntil(
        server.store.read(source),
        (history) =>
          tagged(history, 'RunEnded').length === ends && !server.execution.agentBusy(source),
      )

      const followUps = tagged(events, 'InputQueued').filter(({ background }) => background)

      expect(followUps).toHaveLength(1)
      expect(followUps[0]?.background).toHaveLength(ends - 1)
      expect(followUps[0]?.mayNotify).toBe(mayNotify)
      expect(followUps[0]?.mayCoordinate).toBeUndefined()
      expect(names(provider.requestAt(0)).includes('send_notice')).toBe(mayNotify === true)

      expect(yield* attempt(server, source, target, provider.requestAt(0).runId)).toEqual(results)
    }),
  ),
)
