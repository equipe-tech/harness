import { expect, test } from 'bun:test'

import type { ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Deferred, Effect, Schema, Stream } from 'effect'

import {
  assistantText,
  hold,
  responseEnded,
  scriptedProvider,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { createThread, pollUntil, reply, resultOf, run, tagged } from './scenario.test-utils.ts'
import { projectPair, requestServer } from './thread-requests.fixture.ts'

const decodeReceipt = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ request: InputId })),
)

const sentRequest = (request: ModelRequest, call: string) => {
  const outcome = resultOf(request, call)?.outcome

  if (outcome?._tag !== 'Completed' || typeof outcome.content !== 'string') {
    throw new Error(JSON.stringify(outcome))
  }

  return decodeReceipt(outcome.content).request
}

const answerAfter = (release: Deferred.Deferred<void>, text: string) =>
  Stream.fromEffect(Deferred.await(release)).pipe(Stream.drain, Stream.concat(reply(text)()))

const message = (thread: ThreadId, id: string) =>
  toolCall('message_thread', id, { thread, text: id, notify: true })

test('another thread reaches a coordinator before the request that it waits for finishes', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target, project } = yield* projectPair
      const third = yield* createThread(database, project)
      const release = yield* Deferred.make<void>()
      const sent = yield* Deferred.make<void>()
      let turns = 0

      const route = (request: ModelRequest) => {
        if (request.threadId === target) {
          return answerAfter(release, 'Checked.')
        }

        if (request.threadId === third) {
          return resultOf(request, 'question')
            ? Stream.make(responseEnded())
            : Stream.make(message(source, 'question'), responseEnded('ToolUse'))
        }

        turns += 1

        if (turns === 1) {
          return Stream.make(message(target, 'check'), responseEnded('ToolUse'))
        }

        if (turns === 2) {
          return Stream.fromEffect(Deferred.succeed(sent, undefined)).pipe(
            Stream.drain,
            Stream.concat(
              Stream.make(
                toolCall('wait_thread', 'join', { request: sentRequest(request, 'check') }),
                responseEnded('ToolUse'),
              ),
            ),
          )
        }

        return Stream.make(assistantText('Noted.'), responseEnded())
      }

      const provider = scriptedProvider(Array.from({ length: 12 }, () => route))
      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* execution.submit({ id: source, inputId: InputId.make('start'), text: 'Coordinate.' })

      yield* Deferred.await(sent)

      yield* execution.submit({ id: third, inputId: InputId.make('ask'), text: 'Ask the lead.' })

      const events = yield* pollUntil(store.read(source), (history) =>
        tagged(history, 'InputQueued').some(({ origin }) => origin?.thread === third),
      ).pipe(Effect.timeout('5 seconds'))

      expect(tagged(events, 'ThreadRequestClosed')).toEqual([])

      yield* Deferred.succeed(release, undefined)
    }),
  ))

test('message_thread wakes its sender in a new run when notify is omitted', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair

      const provider = conversation(
        source,
        [
          () =>
            Stream.make(
              toolCall('message_thread', 'send', { thread: target, text: 'Check the API.' }),
              responseEnded('ToolUse'),
            ),
        ],
        reply('Checked.'),
      )

      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* execution.submit({ id: source, inputId: InputId.make('start'), text: 'Coordinate.' })

      const events = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'RunEnded').length === 2 && !execution.agentBusy(source),
      )

      const [request] = tagged(events, 'ThreadRequested')

      const woken = tagged(events, 'InputAccepted').filter(
        ({ inputId }) => inputId === 'outcome:' + request?.request,
      )

      expect(request?.notify).toBe(true)
      expect(woken).toHaveLength(1)
      expect(woken[0]?.runId).not.toBe(request?.runId)
    }),
  ))

test('a coordinator that an outcome wakes can send another request', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair
      const turns: Array<ModelRequest> = []

      const route = (request: ModelRequest) => {
        if (request.threadId === target) {
          return reply('Checked.')()
        }

        turns.push(request)

        if (turns.length === 1) {
          return Stream.make(message(target, 'check'), responseEnded('ToolUse'))
        }

        return turns.length === 3
          ? Stream.make(message(target, 'fix'), responseEnded('ToolUse'))
          : reply('Done.')()
      }

      const provider = scriptedProvider(Array.from({ length: 12 }, () => route))
      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* execution.submit({ id: source, inputId: InputId.make('start'), text: 'Coordinate.' })

      const events = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'RunEnded').length >= 2 && !execution.agentBusy(source),
      )

      expect(turns[2]?.tools.map(({ name }) => name)).toContain('message_thread')
      expect(tagged(events, 'ThreadRequested').map(({ text }) => text)).toEqual(['check', 'fix'])
    }),
  ))

const outcomes = (events: ReadonlyArray<ThreadEvent>) =>
  tagged(events, 'InputQueued').filter(({ origin }) => origin?.kind === 'Outcome')

const outcome = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
)

const conversation = (
  source: ThreadId,
  sender: ReadonlyArray<(request: ModelRequest) => Stream.Stream<ProviderEvent>>,
  recipient: () => Stream.Stream<ProviderEvent>,
) => {
  let turns = 0

  return scriptedProvider(
    Array.from({ length: 12 }, () => (request: ModelRequest) => {
      if (request.threadId !== source) {
        return recipient()
      }

      const turn = sender[turns] ?? reply('Noted.')

      turns += 1

      return turn(request)
    }),
  )
}

test.each([{ when: 'before' }, { when: 'after' }])(
  'an outcome recorded $when the turn of the sender ends wakes it once',
  ({ when }) =>
    run(
      Effect.gen(function* () {
        const { database, directory, source, target } = yield* projectPair
        const finishTurn = yield* Deferred.make<void>()
        const finishWork = yield* Deferred.make<void>()

        const provider = conversation(
          source,
          [
            () => Stream.make(message(target, 'check'), responseEnded('ToolUse')),
            () => answerAfter(finishTurn, 'Sent.'),
          ],
          () => answerAfter(finishWork, 'Checked.'),
        )

        const { execution, store } = yield* requestServer(database, directory, provider)

        yield* execution.submit({ id: source, inputId: InputId.make('start'), text: 'Coordinate.' })

        const [first, second] =
          when === 'before' ? [finishWork, finishTurn] : [finishTurn, finishWork]

        const settled = when === 'before' ? 'ThreadRequestClosed' : 'RunEnded'

        yield* Deferred.succeed(first, undefined)

        const early = yield* pollUntil(
          store.read(source),
          (history) =>
            tagged(history, settled).length === 1 &&
            (when === 'before' || !execution.agentBusy(source)),
        )

        expect(outcomes(early)).toEqual([])

        yield* Deferred.succeed(second, undefined)

        const events = yield* pollUntil(
          store.read(source),
          (history) => tagged(history, 'RunEnded').length === 2 && !execution.agentBusy(source),
        )

        expect(outcomes(events).map(({ text }) => outcome(text))).toMatchObject([
          { status: 'completed', answer: 'Checked.' },
        ])
      }),
    ),
)

test('an outcome does not restart a sender that the user stopped until a later run succeeds', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair
      const waiting = yield* Deferred.make<void>()
      const finishWork = yield* Deferred.make<void>()

      const provider = conversation(
        source,
        [
          () => Stream.make(message(target, 'check'), responseEnded('ToolUse')),
          () => hold(waiting),
        ],
        () => answerAfter(finishWork, 'Checked.'),
      )

      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* execution.submit({ id: source, inputId: InputId.make('start'), text: 'Coordinate.' })

      yield* Deferred.await(waiting)

      yield* execution.cancel(source, provider.requestAt(0).runId)

      yield* Deferred.succeed(finishWork, undefined)

      yield* pollUntil(
        store.read(source),
        (history) =>
          tagged(history, 'ThreadRequestClosed').length === 1 && !execution.agentBusy(source),
      )

      yield* execution.submit({ id: source, inputId: InputId.make('next'), text: 'Go on.' })

      const events = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'RunEnded').length === 2 && !execution.agentBusy(source),
      )

      expect(tagged(events, 'InputAccepted').map(({ inputId }) => inputId)).toEqual([
        InputId.make('start'),
        InputId.make('next'),
        ...outcomes(events).map(({ inputId }) => inputId),
      ])

      expect(outcomes(events)).toHaveLength(1)
    }),
  ))

test('archiving the recipient wakes the sender once with the status alone', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* projectPair
      const started = yield* Deferred.make<void>()

      const provider = conversation(
        source,
        [() => Stream.make(message(target, 'check'), responseEnded('ToolUse'))],
        () => hold(started),
      )

      const { execution, store, catalog } = yield* requestServer(database, directory, provider)

      yield* execution.submit({ id: target, inputId: InputId.make('busy'), text: 'Long task.' })

      yield* Deferred.await(started)

      yield* execution.submit({ id: source, inputId: InputId.make('start'), text: 'Coordinate.' })

      yield* pollUntil(store.read(source), (history) => tagged(history, 'RunEnded').length === 1)

      yield* execution.cancel(target, provider.requestAt(0).runId)

      yield* catalog.archives.archive(target, 5)

      execution.changes.publish(target, 'Durable')

      const events = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'RunEnded').length === 2 && !execution.agentBusy(source),
      )

      const [closed] = tagged(events, 'ThreadRequestClosed')

      expect(closed).toMatchObject({ status: 'unavailable' })
      expect(outcomes(events)).toHaveLength(1)

      expect(outcome(outcomes(events)[0]?.text)).toEqual({
        thread: target,
        request: expect.stringContaining('request:'),
        status: 'unavailable',
        reason: expect.any(String),
      })
    }),
  ))
