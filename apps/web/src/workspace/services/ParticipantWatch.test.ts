import { expect, test } from 'bun:test'

import type { ParticipantView } from '@harness/contracts/participants'
import { Effect, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import {
  directedMessage,
  hostId,
  participantView,
  reviewerId,
  testerId,
} from '../../participants.fixture.ts'
import { requestProtocol } from '../../workspace-rpc.test-utils.ts'
import { ParticipantWatch } from './ParticipantWatch.ts'
import { workspaceWatches } from './WorkspaceClient.ts'

const answers = (...views: ReadonlyArray<ParticipantView | 'Unavailable'>) => {
  const requests: Array<unknown> = []

  const protocol = requestProtocol(({ id, tag, payload }, write) => {
    const view = views[requests.length]

    requests.push({ tag, payload })

    const drop = write({
      _tag: 'Exit',
      requestId: id,
      exit: {
        _tag: 'Failure',
        cause: [{ _tag: 'Fail', error: { _tag: 'WorkspaceError', reason: 'Unavailable' } }],
      },
    })

    if (view === undefined || view === 'Unavailable') {
      return drop
    }

    const send = write({ _tag: 'Chunk', requestId: id, values: [view] })

    return requests.length < views.length ? Effect.andThen(send, drop) : send
  })

  return {
    requests,
    watches: workspaceWatches(protocol, { token: () => undefined, lock: () => undefined }),
  }
}

const frames = (
  { watches }: ReturnType<typeof answers>,
  count: number,
  options?: Parameters<ParticipantWatch['Service']>[1],
) =>
  Effect.gen(function* () {
    const watch = yield* ParticipantWatch

    const collected = yield* watch(hostId, options).pipe(
      Stream.take(count),
      Stream.runCollect,
      Effect.forkChild({ startImmediately: true }),
    )

    yield* TestClock.adjust('1 second')

    return yield* Fiber.join(collected)
  }).pipe(
    Effect.provide(watches),
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const full = { tag: 'WatchParticipants', payload: { conversation: 'host' } }

const roster = { tag: 'WatchParticipants', payload: { conversation: 'host', rosterOnly: true } }

const initial = participantView({ messages: [directedMessage()] })

const fresh = participantView({ participants: [reviewerId, testerId] })

test('a dropped connection keeps the history read-only until the watch returns', async () => {
  const server = answers(initial, fresh)

  expect(await frames(server, 3)).toEqual([initial, { ...initial, reconnecting: true }, fresh])

  expect(server.requests).toEqual([full, full])
})

test('a roster watch asks for no messages and says that it has none', async () => {
  const server = answers(fresh)

  expect(await frames(server, 1, { rosterOnly: true })).toEqual([{ ...fresh, rosterOnly: true }])

  expect(server.requests).toEqual([roster])
})

test('a view kept from the previous watch turns read-only when the next one cannot start', async () => {
  const server = answers('Unavailable', fresh)

  expect(await frames(server, 2, { held: initial })).toEqual([
    { ...initial, reconnecting: true },
    fresh,
  ])
})
