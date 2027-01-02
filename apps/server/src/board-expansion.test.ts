import { expect, test } from 'bun:test'

import { BoardReceipt } from '@harness/contracts/board'
import { InputId } from '@harness/contracts/ids'
import { Deferred, Effect, Stream, Schema } from 'effect'

import {
  scriptedProvider,
  stubModel,
  responseEnded,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { answer, pendingQuestion } from './board-consent.fixture.ts'
import { turn, opening, plan, peers, proposed } from './board-expansion.fixture.ts'
import { resultOf, pollUntil, run, threadProject, tagged, reply } from './scenario.test-utils.ts'
import { privateReference } from './team-board.fixture.ts'
import { requestServer, names, completed, runsEnded } from './thread-requests.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'

test('a solo DM asks once about the exact future readers before starting either peer', () =>
  run(
    Effect.gen(function* () {
      const { history, provider, pending } = yield* opening()

      expect(pending.team).toBe('Confirm')
      expect(pending.questions[0]?.preview).toContain('Check the change')
      expect(pending.questions[0]?.preview).toContain('Reproduce the import failure')
      expect(pending.questions[0]?.preview).not.toContain(privateReference)
      expect(names(provider.requestAt(2))).toContain('start_peers')
      expect(tagged(history, 'ThreadRequested')).toEqual([])
      expect(tagged(history, 'QuestionAsked')).toHaveLength(1)
    }),
  ))

const repeat = turn('start_peers', 'confirm', proposed)

test('one approval starts both peers once and a repeated call cannot start them again', () =>
  run(
    Effect.gen(function* () {
      const { id, store, decide, provider } = yield* opening(
        repeat,
        turn('start_peers', 'retry', proposed),
      )

      yield* decide('Start these peers')

      const events = yield* pollUntil(
        store.read(id),
        (events) => tagged(events, 'RunEnded').length === 1,
      )

      const started = tagged(events, 'ThreadRequested')

      expect(started).toMatchObject([
        { title: 'Investigator', text: 'Reproduce the import failure' },
        { title: 'Reviewer', text: 'Check the change' },
      ])

      const requests = provider.requests.filter((request) => request.threadId === id)
      const retry = yield* Effect.fromNullishOr(requests.at(-1))

      expect(resultOf(retry, 'confirm')?.outcome._tag).toBe('Completed')
      expect(resultOf(retry, 'retry')?.outcome._tag).toBe('Failed')

      const final = yield* pollUntil(
        store.read(id),
        (events) => tagged(events, 'ThreadRequestClosed').length === 2,
      )

      expect(tagged(final, 'ThreadRequestClosed')).toMatchObject([
        { status: 'completed' },
        { status: 'completed' },
      ])

      for (const { target, text, request } of started) {
        const peer = yield* store.read(target)

        expect(tagged(peer, 'InputQueued')).toMatchObject([
          { text, origin: { thread: id, kind: 'Request', request } },
        ])

        expect(tagged(peer, 'InputAccepted')).toHaveLength(1)
        expect(JSON.stringify(peer)).not.toContain(privateReference)
      }
    }),
  ))

const readReceipt = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))

const sevenAfter =
  (settled: Deferred.Deferred<void>): Turn =>
  (request) =>
    Stream.unwrap(Deferred.await(settled).pipe(Effect.as(seven(request))))

const seven: Turn = (request) =>
  turn('start_peers', 'seven', {
    revision: readReceipt(completed(request, 'confirm')).revision,
    peers: Array.from({ length: 7 }, (_, index) => ({
      title: 'Agent ' + index,
      task: 'Take a task',
      checkout: 'current',
    })),
  })(request)

test('an approval counts once, so a batch above what is left asks the user again', () =>
  run(
    Effect.gen(function* () {
      const settled = yield* Deferred.make<void>()
      const server = yield* opening(repeat, sevenAfter(settled))
      const { id, store, decide, execution } = server

      yield* decide('Start these peers')

      yield* pollUntil(
        store.read(id),
        (events) => tagged(events, 'ThreadRequestClosed').length === 2,
      )

      yield* Deferred.succeed(settled, undefined)

      const events = yield* pollUntil(
        store.read(id),
        (events) => tagged(events, 'QuestionAsked').length === 2 && !execution.agentBusy(id),
      )

      const [, again] = tagged(events, 'QuestionAsked')

      expect(again?.questions[0]?.question).toContain('Start 7 new agents now')

      expect(tagged(events, 'ThreadRequested').map(({ title }) => title)).toEqual([
        'Investigator',
        'Reviewer',
      ])
    }),
  ))

test('opening again after the approval returns the Board that the team already has', () =>
  run(
    Effect.gen(function* () {
      const server = yield* opening(turn('open_team', 'replay', {}))
      const { id, decide, provider } = server

      yield* decide('Start these peers')

      const events = yield* runsEnded(server, id, 1)

      expect(readReceipt(completed(provider.requestAt(4), 'replay'))).toEqual({
        ...readReceipt(completed(provider.requestAt(1), 'open')),
        revision: 2,
      })

      expect(tagged(events, 'QuestionAsked')).toHaveLength(1)
    }),
  ))

test('an agent can adjust the batch after the approval without a second question', () =>
  run(
    Effect.gen(function* () {
      const server = yield* opening(
        turn('start_peers', 'confirm', { ...proposed, peers: [...peers].reverse() }),
      )

      const { id, decide } = server

      yield* decide('Start these peers')

      const events = yield* runsEnded(server, id, 1)

      expect(tagged(events, 'QuestionAsked')).toHaveLength(1)

      expect(tagged(events, 'ThreadRequested')).toMatchObject([
        { title: 'Reviewer' },
        { title: 'Investigator' },
      ])
    }),
  ))

const contest = Effect.gen(function* () {
  const both = yield* Deferred.make<void>()
  let arrived = 0

  const compete = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        arrived++

        if (arrived === 2) {
          yield* Deferred.succeed(both, undefined)
        }

        yield* Deferred.await(both)

        return Stream.make(
          toolCall('work_board', 'take', { revision: 3, action: { _tag: 'Claim' } }),
          responseEnded('ToolUse'),
        )
      }),
    )

  const play: Turn = (request) => {
    const outcome = resultOf(request, 'take')?.outcome

    if (!outcome) {
      return compete()
    }

    if (outcome._tag !== 'Completed' || resultOf(request, 'release')) {
      return reply('Done.')()
    }

    const { task, attempt } = readReceipt(outcome.content)

    return turn('work_board', 'release', {
      revision: 4,
      action: { _tag: 'Release', task: task ?? '', attempt: attempt ?? '' },
    })(request)
  }

  return play
})

test('two approved peers competing at the same revision get one claim and only its owner can release it', () =>
  run(
    Effect.gen(function* () {
      const { id, directory, database } = yield* threadProject
      const play = yield* contest
      const planner = [...plan, repeat, reply('Requested.')]

      const route: Turn = (request) =>
        request.threadId === id ? (planner.shift() ?? reply('Done.'))(request) : play(request)

      const provider = scriptedProvider(
        Array.from({ length: 12 }, () => route),
        [{ ...stubModel, contextWindow: 200_000 }],
      )

      const server = yield* requestServer(
        database,
        directory,
        provider,
        undefined,
        undefined,
        undefined,
        { teamPlanning: true },
      )

      const { execution, store } = server

      yield* execution.submit({
        id,
        inputId: InputId.make('group'),
        text: 'Investigate with two peers.',
      })

      yield* execution.follow({ id, after: 0, resume: false }).pipe(Stream.runDrain)

      const pending = yield* pendingQuestion({ source: id, database }, { ...server, provider })

      yield* execution.submit(
        answer(id, pending, { _tag: 'Answered', answers: [{ choices: ['Start these peers'] }] }),
      )

      yield* pollUntil(
        store.read(id),
        (events) => tagged(events, 'ThreadRequestClosed').length === 2,
      )

      const attempts = provider.requests.filter(
        (request) =>
          request.threadId !== id && resultOf(request, 'take') && !resultOf(request, 'release'),
      )

      expect(new Set(attempts.map((request) => request.threadId)).size).toBe(2)

      expect(attempts).toHaveLength(2)

      expect(new Set(attempts.map((request) => resultOf(request, 'take')?.outcome._tag))).toEqual(
        new Set(['Completed', 'Failed']),
      )

      const owner = yield* Effect.fromNullishOr(
        attempts.find((request) => resultOf(request, 'take')?.outcome._tag === 'Completed'),
      )

      const claimed = readReceipt(completed(owner, 'take'))

      expect(claimed.revision).toBe(4)
      expect(claimed.attempt).toBeDefined()

      const released = yield* Effect.fromNullishOr(
        provider.requests.find((request) => resultOf(request, 'release')),
      )

      expect(released.threadId).toBe(owner.threadId)

      expect(readReceipt(completed(released, 'release'))).toMatchObject({
        revision: 5,
        task: claimed.task,
      })
    }),
  ))
