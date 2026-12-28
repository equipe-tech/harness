import { expect, test } from 'bun:test'

import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { projectThreadStatus } from '@harness/agent-loop/thread-status'
import { InputId, NoticeId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { makeThreadLifecycle } from '@harness/thread-runtime/thread-lifecycle'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Stream } from 'effect'

import {
  assistantText,
  hold,
  responseEnded,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { pollUntil, reply, resultOf, run, tagged } from './scenario.test-utils.ts'
import { projectPair, requestServer, scripted } from './thread-requests.fixture.ts'

const noticeFrom = (source: ThreadId, target: ThreadId, text: string) =>
  [
    target,
    { notice: NoticeId.make(text), source, text },
    { coordination: { source, target } },
  ] as const

const heard = (request: ModelRequest | undefined, text: string) =>
  request?.messages.filter(
    (message) => message._tag === 'RunNote' && message.text.endsWith(`: "${text}"`),
  ).length

test('an idle thread stays idle, can be completed and reads the notice once in its next run', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair
      const provider = scripted(reply('Done.'))

      const quiet = yield* Effect.scoped(
        Effect.gen(function* () {
          const { execution, store, catalog } = yield* requestServer(database, directory, provider)

          yield* execution.submit({ id: target, inputId: InputId.make('one'), text: 'Start.' })

          const before = yield* pollUntil(
            store.read(target),
            (events) => tagged(events, 'RunEnded').length === 1 && !execution.agentBusy(target),
          )

          const notice = noticeFrom(source, target, 'hold')

          expect(yield* execution.queueNotice(...notice)).toBe('queued')
          expect(yield* execution.queueNotice(...notice)).toBe('repeated')

          const after = yield* store.read(target)

          expect(after.slice(before.length)).toMatchObject([
            { _tag: 'ThreadNoticeQueued', source, text: 'hold' },
          ])

          expect(projectThreadStatus(after, 0, false)).toEqual(
            projectThreadStatus(before, 0, false),
          )

          expect(execution.agentBusy(target)).toBe(false)

          return { sequence: after.length, catalog: yield* catalog.find(target) }
        }),
      )

      const { change } = makeThreadLifecycle(database, yield* makeThreadAuthority)

      expect(
        yield* change({
          id: target,
          sequence: quiet.sequence,
          revision: null,
          change: { _tag: 'Complete' },
        }),
      ).toMatchObject({ state: 'Completed' })

      expect(provider.requests).toHaveLength(1)

      const { execution, store } = yield* requestServer(database, directory, provider)

      for (const [index, inputId] of ['two', 'three'].entries()) {
        yield* execution.submit({ id: target, inputId: InputId.make(inputId), text: 'Go on.' })

        yield* pollUntil(
          store.read(target),
          (events) =>
            tagged(events, 'RunEnded').length === index + 2 && !execution.agentBusy(target),
        )
      }

      expect(heard(provider.requestAt(1), 'hold')).toBe(1)
      expect(heard(provider.requestAt(2), 'hold')).toBe(1)
      expect(tagged(yield* store.read(target), 'ThreadNoticeRead')).toHaveLength(1)
      expect(yield* store.read(source)).toEqual([])
    }),
  ))

test('a run parked on a worker reads the notice while the worker goes on', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair
      const working = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const turns: Array<ModelRequest> = []

      const provider = scripted((request) => {
        if (request.threadId !== target) {
          return Stream.fromEffect(
            Effect.andThen(Deferred.succeed(working, undefined), Deferred.await(finish)),
          ).pipe(Stream.drain, Stream.concat(reply('Seven files.')()))
        }

        turns.push(request)

        return turns.length === 1
          ? Stream.make(
              toolCall('delegate', 'files', { task: 'Count the files.' }),
              responseEnded('ToolUse'),
            )
          : reply(turns.length === 2 ? 'The worker goes on.' : 'Seven.')()
      })

      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* execution.submit({ id: target, inputId: InputId.make('count'), text: 'Count.' })

      yield* Deferred.await(working)

      yield* pollUntil(
        Effect.sync(() => execution.agentBusy(target)),
        (busy) => !busy,
      )

      expect(yield* execution.queueNotice(...noticeFrom(source, target, 'hold'))).toBe('queued')

      const parked = yield* pollUntil(
        store.read(target),
        (events) => tagged(events, 'ResponseEnded').length === 2,
      )

      expect(heard(turns[1], 'hold')).toBe(1)
      expect(turns[1]?.runId).toBe(provider.requestAt(0).runId)
      expect(tagged(parked, 'TaskFinished')).toEqual([])
      expect(tagged(parked, 'RunEnded')).toEqual([])

      yield* Deferred.succeed(finish, undefined)

      yield* pollUntil(store.read(target), (events) => tagged(events, 'RunEnded').length === 1)

      expect(turns).toHaveLength(3)

      expect(turns[2] && resultOf(turns[2], 'files')).toMatchObject({
        outcome: { _tag: 'Completed', content: expect.stringContaining('Seven files.') },
      })
    }),
  ))

test('a notice inside the run of a request changes neither its answer nor its status', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair
      const working = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const turns = { sender: 0, recipient: 0 }

      const provider = scripted((request) => {
        if (request.threadId === source) {
          turns.sender += 1

          return turns.sender === 1
            ? Stream.make(
                toolCall('message_thread', 'check', { thread: target, text: 'Check it.' }),
                responseEnded('ToolUse'),
              )
            : reply('Noted.')()
        }

        turns.recipient += 1

        return turns.recipient === 1
          ? Stream.fromEffect(
              Effect.andThen(Deferred.succeed(working, undefined), Deferred.await(finish)),
            ).pipe(
              Stream.drain,
              Stream.concat(
                Stream.make(
                  assistantText('Checking.'),
                  toolCall('exec', 'step', { code: 'text("ok")' }),
                  responseEnded('ToolUse'),
                ),
              ),
            )
          : reply('The contract matches.')()
      })

      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* execution.submit({ id: source, inputId: InputId.make('start'), text: 'Coordinate.' })

      yield* Deferred.await(working)

      yield* execution.queueNotice(...noticeFrom(source, target, 'hold'))

      yield* Deferred.succeed(finish, undefined)

      const events = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'ThreadRequestClosed').length === 1,
      )

      expect(tagged(events, 'ThreadRequestClosed')).toMatchObject([
        { status: 'completed', answer: 'The contract matches.' },
      ])

      const recipient = yield* store.read(target)

      expect(tagged(recipient, 'ThreadNoticeRead')).toHaveLength(1)
      expect(tagged(recipient, 'InputAccepted')).toHaveLength(1)
    }),
  ))

test('a restart keeps a notice that a working thread had not read, for the same run', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair
      const working = yield* Deferred.make<void>()
      let turns = 0

      const provider = scripted(() => {
        turns += 1

        return turns === 1 ? hold(working) : reply('Continued.')()
      })

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { execution } = yield* requestServer(database, directory, provider)

          yield* execution.submit({ id: target, inputId: InputId.make('work'), text: 'Work.' })

          yield* Deferred.await(working)

          yield* execution.queueNotice(...noticeFrom(source, target, 'hold'))
        }),
      )

      const { execution, store } = yield* requestServer(database, directory, provider)

      expect(tagged(yield* store.read(target), 'ThreadNoticeRead')).toEqual([])

      yield* execution
        .follow({ id: target, after: 0, resume: true })
        .pipe(Stream.runDrain, Effect.forkScoped)

      yield* pollUntil(store.read(target), (events) => tagged(events, 'RunEnded').length === 1)

      expect(provider.requestAt(1).runId).toBe(provider.requestAt(0).runId)
      expect(heard(provider.requestAt(1), 'hold')).toBe(1)
      expect(tagged(yield* store.read(target), 'ThreadNoticeRead')).toHaveLength(1)
    }),
  ))
