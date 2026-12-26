import { expect, test } from 'bun:test'

import { residentDatabaseWorkers, serverDatabase } from '@harness/agent-loop/thread-database'
import { readInputReceiptEvents } from '@harness/agent-loop/thread-store'
import { InputId, RunId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import type { Scope } from 'effect'

import {
  hold,
  scriptedProvider,
  stop,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { delayedReply } from '../../../packages/agent-loop/src/database-reply.fixture.ts'
import { run, serve, threadProject } from './scenario.test-utils.ts'
import { savedEvents } from './thread-attempt.ts'
import { projectPair } from './thread-requests.fixture.ts'

const inputId = InputId.make('fresh')
const text = 'Deliver once.'
const fork = Effect.forkChild({ startImmediately: true })

const withServer = <E>(
  { database, directory }: { readonly database: string; readonly directory: string },
  provider: ReturnType<typeof scriptedProvider>,
  use: (
    execution: Effect.Success<ReturnType<typeof serve>>,
    reply: Effect.Success<typeof delayedReply>,
    idle: Effect.Effect<unknown>,
  ) => Effect.Effect<void, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const reply = yield* delayedReply

    yield* Effect.gen(function* () {
      const execution = yield* serve(database, provider, directory)

      const idle = execution.working.pipe(
        Stream.filter((working) => !working),
        Stream.runHead,
      )

      yield* use(execution, reply, idle)
    }).pipe(Effect.scoped, Effect.provide(residentDatabaseWorkers(database, reply.start)))
  })

test('an idle send returns on the queue reply and waits for the acceptance reply to call the provider', () =>
  run(
    Effect.gen(function* () {
      const project = yield* threadProject
      const { database, id } = project
      const entered = yield* Deferred.make<void>()
      const provider = scriptedProvider([() => hold(entered)])
      const request = { id, inputId, text }
      const receipt = readInputReceiptEvents(database, id, inputId)

      yield* withServer(project, provider, (execution, reply) =>
        Effect.gen(function* () {
          const storage = yield* serverDatabase(database).pipe(
            Effect.filterOrFail((db) => db !== undefined),
          )

          const hints: Array<string> = []

          yield* storage.subscribeHistory(id, () => hints.push('commit'))

          reply.hold('Append')

          const send = yield* fork(execution.submit(request))
          const queue = yield* reply.next

          yield* Effect.gen(function* () {
            expect(yield* receipt).toMatchObject([{ sequence: 1, _tag: 'InputQueued', inputId }])
            expect(yield* execution.acceptedInput(request)).toBe(false)
            expect(send.pollUnsafe()).toBeUndefined()
            expect(execution.tail(id)).toBeUndefined()
            expect(hints).toEqual([])
            expect(provider.requests).toEqual([])
          }).pipe(Effect.onError(() => Effect.sync(queue)))

          queue()

          reply.hold('Append')

          const accept = yield* reply.next

          yield* Effect.gen(function* () {
            expect(yield* Fiber.join(send)).toBe(inputId)
            expect(yield* execution.acceptedInput(request)).toBe(true)
            expect(execution.tail(id)?.sequence).toBe(1)
            expect(hints).toEqual(['commit'])
            expect(provider.requests).toEqual([])
          }).pipe(Effect.ensuring(Effect.sync(accept)))

          yield* Deferred.await(entered)

          const { runId, firstAcceptedSequence } = provider.requestAt(0)

          expect(firstAcceptedSequence).toBe(2)

          expect(yield* receipt).toMatchObject([
            { sequence: 1, _tag: 'InputQueued', inputId },
            { sequence: 2, _tag: 'InputAccepted', inputId, runId },
          ])

          expect(execution.tail(id)?.sequence).toBe(2)
          expect(hints).toEqual(['commit', 'commit'])

          yield* execution.cancel(id, RunId.make('stale'))

          expect(yield* savedEvents(database, id)).toEqual(yield* receipt)

          yield* execution.cancel(id, runId)

          expect((yield* savedEvents(database, id)).at(-1)).toMatchObject({
            sequence: 3,
            _tag: 'RunCancelled',
            runId,
          })
        }),
      )
    }),
  ))

test('a lost first append reply leaves an idle send recoverable exactly once after restart', () =>
  run(
    Effect.gen(function* () {
      const project = yield* threadProject
      const { database, id } = project
      const request = { id, inputId, text }
      const provider = scriptedProvider([stop])

      yield* withServer(project, provider, (execution, reply) =>
        Effect.gen(function* () {
          reply.loseAppend('Close')

          expect((yield* Effect.flip(execution.submit(request))).reason).toBe('Unavailable')
          expect(yield* execution.acceptedInput(request)).toBe(false)

          expect(yield* savedEvents(database, id)).toMatchObject([
            { sequence: 1, _tag: 'InputQueued', inputId, text },
          ])

          expect(provider.requests).toEqual([])
        }),
      )

      yield* withServer(project, provider, (execution, _reply, idle) =>
        Effect.gen(function* () {
          const changed = yield* Effect.flip(execution.submit({ ...request, text: 'Replacement' }))

          expect(changed.reason).toBe('InvalidInput')

          const send = execution.submit(request)
          const receipts = yield* Effect.all([send, send], { concurrency: 'unbounded' })

          yield* idle

          expect(receipts).toEqual([inputId, inputId])
          expect(yield* execution.acceptedInput(request)).toBe(true)

          expect(provider.requests).toMatchObject([
            { firstAcceptedSequence: 2, messages: [{ text }] },
          ])

          const { runId } = provider.requestAt(0)

          expect(yield* savedEvents(database, id)).toMatchObject([
            { sequence: 1, _tag: 'InputQueued', inputId, text },
            { sequence: 2, _tag: 'InputAccepted', inputId, runId },
            { sequence: 3, _tag: 'ResponseEnded', runId },
            { sequence: 4, _tag: 'RunEnded', runId },
          ])
        }),
      )
    }),
  ))

test('a lost acceptance reply pauses the original run until explicit continuation, not a receipt retry', () =>
  run(
    Effect.gen(function* () {
      const project = yield* threadProject
      const { database, id } = project
      const request = { id, inputId, text }
      const provider = scriptedProvider([stop])

      yield* withServer(project, provider, (execution, reply, idle) =>
        Effect.gen(function* () {
          reply.hold('Append')

          const send = yield* fork(execution.submit(request))
          const queue = yield* reply.next

          queue()

          reply.loseAppend('Close')

          expect(yield* Fiber.join(send)).toBe(inputId)

          yield* reply.closed

          yield* idle

          const paused = yield* savedEvents(database, id)
          const accepted = paused[1]

          if (accepted?._tag !== 'InputAccepted') {
            return yield* Effect.die('Missing accepted input')
          }

          const { runId } = accepted

          expect(paused).toMatchObject([
            { sequence: 1, _tag: 'InputQueued', inputId },
            { sequence: 2, _tag: 'InputAccepted', inputId },
            { sequence: 3, _tag: 'RunPaused', runId, reason: 'ThreadStoreFailed' },
          ])

          expect(yield* execution.authority.isLive(id)).toBe(false)

          expect(
            (yield* Effect.flip(execution.authority.withOwnership(id, () => Effect.void))).reason,
          ).toBe('Busy')

          expect(yield* execution.submit(request)).toBe(inputId)
          expect(yield* savedEvents(database, id)).toEqual(paused)
          expect(provider.requests).toEqual([])

          const resume = InputId.make('resume')

          yield* execution.submit({ id, inputId: resume, text: '', continuation: true })

          yield* idle

          expect(provider.requests).toMatchObject([{ firstAcceptedSequence: 5, runId }])

          expect((yield* savedEvents(database, id)).slice(3)).toMatchObject([
            { sequence: 4, _tag: 'InputQueued', inputId: resume, continuation: true },
            { sequence: 5, _tag: 'InputAccepted', inputId: resume, runId },
            { sequence: 6, _tag: 'ResponseEnded', runId },
            { sequence: 7, _tag: 'RunEnded', runId },
          ])
        }),
      )
    }),
  ))

test('revocation ordered behind a queued agent input prevents its acceptance despite prior authorization', () =>
  run(
    Effect.gen(function* () {
      const pair = yield* projectPair
      const { source, target, database, allow } = pair
      const provider = scriptedProvider([stop])
      const origin = { thread: source, request: inputId, kind: 'Request' } as const
      const authorize = Effect.succeed({ coordination: { source, target } })

      yield* withServer(pair, provider, (execution, reply) =>
        Effect.gen(function* () {
          reply.hold('Append')

          const send = yield* fork(execution.submitAgent(target, inputId, text, origin, authorize))
          const queue = yield* reply.next
          const revoke = yield* fork(allow(false))

          queue()

          yield* Fiber.join(revoke)

          expect(yield* Effect.result(Fiber.join(send))).toMatchObject({
            _tag: 'Failure',
            failure: { reason: 'Unauthorized' },
          })

          expect(yield* readInputReceiptEvents(database, target, inputId)).toMatchObject([
            { sequence: 1, _tag: 'InputQueued', inputId, origin },
            { sequence: 2, _tag: 'InputWithdrawn', inputId },
          ])

          expect(provider.requests).toEqual([])
        }),
      )
    }),
  ))
