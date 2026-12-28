import { expect, test } from 'bun:test'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { NoticeId, RunId, ThreadId } from '@harness/contracts/ids'
import { makeThreadAuthority, readStoredThread } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Fiber, Option, Semaphore } from 'effect'

import { loopLayer, scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { run } from './scenario.test-utils.ts'
import { makeThreadCancellation, registerRunOwner } from './thread-cancellation.ts'
import type { RunOwner } from './thread-cancellation.ts'
import { projectPair } from './thread-requests.fixture.ts'

const notice = (source: ThreadId) => ({ notice: NoticeId.make('hold'), source, text: 'Hold.' })

test('two threads that notify each other during their cancellation fail instead of waiting', () =>
  run(
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const owners = new Map<ThreadId, RunOwner>()
      const first = ThreadId.make('first')
      const second = ThreadId.make('second')
      const notified = yield* Deferred.make<void>()

      const cancelling = {
        [first]: yield* Deferred.make<void>(),
        [second]: yield* Deferred.make<void>(),
      }

      const stoppedAfterTools: AgentLoop['Service'] = {
        ...loop,
        cancel: (id) =>
          Effect.andThen(
            Deferred.succeed(cancelling[id] ?? notified, undefined),
            Deferred.await(notified),
          ),
      }

      yield* registerRunOwner(owners, first, stoppedAfterTools)

      yield* registerRunOwner(owners, second, stoppedAfterTools)

      const owner = (id: ThreadId) => Option.getOrThrow(Option.fromUndefinedOr(owners.get(id)))

      const cancellations = yield* Effect.forEach([first, second], (id) =>
        Effect.forkChild(owner(id).cancel(RunId.make('run'))),
      )

      yield* Effect.forEach(Object.values(cancelling), Deferred.await)

      const refused = yield* Effect.forEach(
        [
          [first, second],
          [second, first],
        ] as const,
        ([source, target]) =>
          Effect.flip(
            owner(target).queueNotice?.(notice(source), { coordination: { source, target } }) ??
              Effect.void,
          ),
        { concurrency: 'unbounded' },
      )

      expect(refused).toMatchObject([{ reason: 'Busy' }, { reason: 'Busy' }])

      yield* Deferred.succeed(notified, undefined)

      yield* Fiber.joinAll(cancellations)
    }).pipe(Effect.provide(loopLayer(scriptedProvider([]).layer, []))),
  ))

test('a thread whose loop is busy makes its owner refuse the notice as busy', () =>
  run(
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const owners = new Map<ThreadId, RunOwner>()
      const target = ThreadId.make('target')
      const source = ThreadId.make('source')

      yield* registerRunOwner(owners, target, {
        ...loop,
        queueNotice: () => Effect.succeed('busy'),
      })

      const refused = yield* Effect.flip(
        owners.get(target)?.queueNotice?.(notice(source), { coordination: { source, target } }) ??
          Effect.void,
      )

      expect(refused).toMatchObject({ reason: 'Busy' })
    }).pipe(Effect.provide(loopLayer(scriptedProvider([]).layer, []))),
  ))

test('a notice for a thread that is just starting fails instead of waiting for its turn', () =>
  run(
    Effect.gen(function* () {
      const { database, source, target } = yield* projectPair
      const turn = yield* Semaphore.make(1)
      const changed: Array<ThreadId> = []

      const { queueNotice } = makeThreadCancellation({
        database,
        read: (thread) => readStoredThread(database, thread),
        authority: yield* makeThreadAuthority,
        owner: () => undefined,
        isRunning: () => false,
        pausedInbox: () => undefined,
        ownershipChanged: (id) => {
          changed.push(id)
        },
      })

      const send = queueNotice(
        target,
        notice(source),
        { coordination: { source, target } },
        Effect.succeed(turn),
      )

      expect(yield* turn.withPermit(Effect.flip(send))).toMatchObject({ reason: 'Busy' })
      expect(yield* send).toBe('queued')
      expect(yield* send).toBe('repeated')
      expect(changed).toEqual([target])

      const events = yield* ThreadStore.use((store) => store.read(target)).pipe(
        Effect.provide(ThreadStore.sqlite(database)),
      )

      expect(events).toMatchObject([{ _tag: 'ThreadNoticeQueued' }])
    }),
  ))
