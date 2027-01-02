import { expect, test } from 'bun:test'

import { CompactionId, InputId, ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { compactionsHeader } from '@harness/contracts/thread-compaction'
import { ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'

import { scriptedProvider, stubModel } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { olderClient } from './legacy-thread-requests.ts'
import { answer, fixture, recover, runId, schedule } from './quota-resume.fixture.ts'
import { pollUntil, reply, run, startedInput } from './scenario.test-utils.ts'
import { ask, reasonOf, sideProject, sideServer, working } from './side-chats.fixture.ts'
import { projectWork } from './timeline.ts'

const long = `Long answer. ${'word '.repeat(2000)}`

const replies = {
  First: reply(long),
  Second: reply('Short answer.'),
  Third: reply('Continued.'),
  Work: working,
  'Side first': reply(long),
  'Side second': reply('Side answer.'),
}

const conversation = Effect.gen(function* () {
  const project = yield* sideProject
  const server = yield* sideServer(project, replies)
  const parent = yield* server.create('First')

  yield* server.settled(parent)

  yield* server.send(parent, 'Second')

  yield* pollUntil(
    project.store.read(parent),
    (events) => events.filter(({ _tag }) => _tag === 'RunEnded').length === 2,
  )

  yield* server.settled(parent)

  const compact = (id: ThreadId, name: string) =>
    server.rpc.CompactThread({ id, compaction: CompactionId.make(name) })

  const shown = (id: ThreadId) =>
    Effect.map(
      server.rpc.GetThread({ id }, { headers: { [compactionsHeader]: '1' } }),
      ({ timeline }) =>
        timeline.flatMap((entry) => (entry._tag === 'Compaction' ? [entry.status] : [])),
    )

  return { ...server, project, parent, compact, shown }
})

test('two windows compact an idle thread once, and the next request reads the summary', () =>
  run(
    Effect.gen(function* () {
      const { compact, parent, shown, send, requests, settled } = yield* conversation

      const receipts = yield* Effect.all([compact(parent, 'one'), compact(parent, 'two')], {
        concurrency: 'unbounded',
      })

      expect(receipts.toSorted()).toEqual(['Compacted', 'NothingToCompact'])
      expect(yield* shown(parent)).toEqual(['Compacted', 'NothingToCompact'])
      expect(requests).toHaveLength(2)

      yield* send(parent, 'Third')

      yield* pollUntil(
        Effect.sync(() => requests),
        ({ length }) => length === 3,
      )

      yield* settled(parent)

      const sent = JSON.stringify(requests.at(-1)?.messages)

      expect(sent).toContain('# Compacted history')
      expect(sent).not.toContain(long)
    }),
  ))

test('a compaction waits for a live run, and stopping that run stops it', () =>
  run(
    Effect.gen(function* () {
      const { compact, parent, shown, send, project, rpc } = yield* conversation

      yield* send(parent, 'Work')

      const events = yield* pollUntil(
        project.store.read(parent),
        (saved) => saved.filter(({ _tag }) => _tag === 'InputAccepted').length === 3,
      )

      const accepted = events.findLast((event) => event._tag === 'InputAccepted')

      expect(yield* compact(parent, 'live')).toBe('Queued')
      expect(yield* shown(parent)).toEqual(['Queued'])

      yield* rpc.CancelThreadRun({ id: parent, runId: accepted?.runId ?? RunId.make('missing') })

      expect(yield* shown(parent)).toEqual(['Stopped'])
      expect(yield* compact(parent, 'after')).toBe('Compacted')
    }),
  ))

test('a side chat compacts its own history, and the server refuses threads that take no input', () =>
  run(
    Effect.gen(function* () {
      const { compact, parent, shown, send, settled, project, rpc } = yield* conversation
      const side = yield* rpc.StartSideChat(ask(parent, 'side', 'Side first'))

      yield* settled(side)

      yield* send(side, 'Side second')

      yield* pollUntil(
        project.store.read(side),
        (events) => events.filter(({ _tag }) => _tag === 'RunEnded').length === 2,
      )

      yield* settled(side)

      const before = (yield* project.store.read(parent)).length

      expect(yield* compact(side, 'side')).toBe('Compacted')
      expect(yield* shown(side)).toEqual(['Compacted'])
      expect((yield* project.store.read(parent)).length).toBe(before)

      const worker = ThreadId.make('worker')

      yield* project.threads.prepareWorker(worker, parent)

      expect(yield* reasonOf(compact(worker, 'worker'))).toBe('WorkerThread')
      expect(yield* reasonOf(compact(ThreadId.make('missing'), 'missing'))).toBe('NotFound')

      yield* rpc.ArchiveThread({ id: parent })

      expect(yield* reasonOf(compact(parent, 'archived'))).toBe('Archived')
    }),
  ))

const response = (text: string): ReadonlyArray<ThreadEventData> => [
  {
    _tag: 'ItemCompleted',
    runId,
    responseId: ResponseId.make(text.slice(0, 5)),
    item: { _tag: 'AssistantText', text },
  },
  {
    _tag: 'ResponseEnded',
    runId,
    responseId: ResponseId.make(text.slice(0, 5)),
    decision: 'Continue',
    model: 'stub',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    promptCharacters: 0,
  },
]

test('a scheduled resume survives a compaction and continues from the summary', () =>
  run(
    Effect.gen(function* () {
      const provider = scriptedProvider([answer], [{ ...stubModel, contextWindow: 200_000 }])

      const { start, seed, request, detail, events, target } = yield* fixture(recover, provider, [
        ...response(long),
        ...response('Short answer.'),
      ])

      yield* seed

      const execution = yield* start

      yield* execution.setQuotaResume(request)

      const compaction = CompactionId.make('paused')

      expect(yield* execution.compact({ id: target.id, compaction })).toBe('Compacted')

      const paused = yield* detail

      expect(paused.quotaResume?.schedule?.resetsAt).toBe(schedule.resetsAt)
      expect(paused.stopSequence).toBe(target.stopSequence)

      yield* TestClock.setTime(2500)

      yield* TestClock.withLive(pollUntil(events, (saved) => saved.at(-1)?._tag === 'RunEnded'))

      expect(JSON.stringify(provider.requestAt(0).messages)).not.toContain(long)
    }).pipe(Effect.provide(TestClock.layer())),
  ))

const compaction = CompactionId.make('shown')
const queuedRun = RunId.make('run')

const data: ReadonlyArray<ThreadEventData> = [
  ...startedInput(InputId.make('first'), queuedRun),
  { _tag: 'CompactionRequested', compaction },
  ...response('Done.').map((event) => ({ ...event, runId: queuedRun })),
  { _tag: 'RunEnded', runId: queuedRun },
  {
    _tag: 'HistoryCompacted',
    runId: queuedRun,
    reason: 'Requested',
    firstKept: ThreadSequence.make(4),
    summary: '',
    excerpts: [],
    dropped: 0,
  },
  { _tag: 'CompactionEnded', compaction, status: 'Compacted', tokens: { before: 900, after: 90 } },
]

const history = data.map((event, index) => ({
  ...event,
  sequence: ThreadSequence.make(index + 1),
  recordedAt: null,
}))

test('the timeline shows a queued compaction last and replaces it with its result', () => {
  expect(projectWork(history.slice(0, 4)).timeline.at(-1)).toEqual({
    _tag: 'Compaction',
    sequence: ThreadSequence.make(3),
    status: 'Queued',
  })

  expect(projectWork(history).timeline.slice(1)).toMatchObject([
    { _tag: 'Message', text: 'Done.' },
    { _tag: 'Compaction', sequence: 8, status: 'Compacted', tokens: { before: 900, after: 90 } },
  ])
})

test('a client without the compactions header reads a message and receives no new event', () => {
  const headers = {
    'x-harness-thread-requests': '1',
    'x-harness-thread-notices': '1',
    'x-harness-side-chats': '1',
    'x-harness-room-posts': '1',
  }

  const older = olderClient(headers)
  const shows = history.map((event) => older?.shows({ _tag: 'EventAppended', event }))

  expect(shows).toEqual([true, true, false, true, true, true, false, false])
  expect(olderClient({ ...headers, [compactionsHeader]: '1' })).toBeUndefined()
})
