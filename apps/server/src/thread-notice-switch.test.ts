import { expect, test } from 'bun:test'

import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { InputId, NoticeId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Stream } from 'effect'

import { responseEnded, toolCall } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { pollUntil, reply, run, tagged } from './scenario.test-utils.ts'
import { projectPair, requestServer, scripted } from './thread-requests.fixture.ts'

const notes = (request: ModelRequest | undefined) =>
  request?.messages.flatMap((message) => (message._tag === 'RunNote' ? [message.text] : []))

const saved = (source: ThreadId) =>
  ({ _tag: 'ThreadNoticeQueued', notice: NoticeId.make('hold'), source, text: 'hold' }) as const

test('a run started while collaboration is off leaves the notice for the first run after it', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target, allow } = yield* projectPair
      const provider = scripted(reply('Done.'))
      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* store.append(target, saved(source))

      const [queued] = yield* store.read(target)

      const turn = (id: string, ended: number) =>
        Effect.andThen(
          execution.submit({ id: target, inputId: InputId.make(id), text: 'Go on.' }),
          pollUntil(
            store.read(target),
            (events) => tagged(events, 'RunEnded').length === ended && !execution.agentBusy(target),
          ),
        )

      yield* allow(false)

      expect(tagged(yield* turn('off', 1), 'ThreadNoticeRead')).toEqual([])
      expect(notes(provider.requestAt(0))).toEqual([])

      yield* allow(true)

      expect(tagged(yield* turn('on', 2), 'ThreadNoticeRead')).toMatchObject([
        { notice: 'hold', sentAt: queued?.recordedAt },
      ])

      expect(notes(provider.requestAt(1))).toEqual([expect.stringMatching(/: "hold"$/u)])
    }),
  ))

test('a parked run asks the model nothing while collaboration is off and continues once it is on', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target, allow } = yield* projectPair
      const working = yield* Deferred.make<void>()
      const turns: Array<ModelRequest> = []

      const provider = scripted((request) => {
        if (request.threadId !== target) {
          return Stream.fromEffect(
            Effect.andThen(Deferred.succeed(working, undefined), Effect.never),
          )
        }

        turns.push(request)

        return turns.length === 1
          ? Stream.make(
              toolCall('delegate', 'files', { task: 'Count the files.' }),
              responseEnded('ToolUse'),
            )
          : reply('The worker goes on.')()
      })

      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* execution.submit({ id: target, inputId: InputId.make('count'), text: 'Count.' })

      yield* Deferred.await(working)

      yield* pollUntil(
        Effect.sync(() => execution.agentBusy(target)),
        (busy) => !busy,
      )

      yield* allow(false)

      yield* store.append(target, saved(source))

      yield* Effect.sleep('2500 millis')

      expect(turns).toHaveLength(1)

      yield* allow(true)

      yield* pollUntil(store.read(target), (events) => tagged(events, 'ResponseEnded').length === 2)

      expect(notes(turns[1])).toEqual([expect.stringMatching(/: "hold"$/u)])
      expect(turns).toHaveLength(2)
    }),
  ))
