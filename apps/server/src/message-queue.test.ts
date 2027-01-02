import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { ChangeQueuedMessage } from '@harness/contracts/message-queue'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { pollUntil, reply, run, tagged } from './scenario.test-utils.ts'
import { ask, sideProject, sideServer, working } from './side-chats.fixture.ts'
import { resumeWaitingQueues } from './waiting-queues.ts'

const first = InputId.make('first')
const second = InputId.make('second')

const queuedTexts = ({ timeline }: ThreadDetail) =>
  timeline.flatMap((entry) =>
    entry._tag === 'Message' && entry.queued && entry.queue
      ? [{ text: entry.text, position: entry.queue.position }]
      : [],
  )

const queueServer = Effect.gen(function* () {
  const project = yield* sideProject
  const release = yield* Deferred.make<void>()

  const server = yield* sideServer(project, {
    Work: working,
    Finish: () =>
      Stream.fromEffect(Effect.as(Deferred.await(release), assistantText('Done.'))).pipe(
        Stream.concat(Stream.make(responseEnded())),
      ),
    Ask: () =>
      Stream.make(
        toolCall('ask', 'question', { questions: [{ question: 'Allow?' }] }),
        responseEnded('ToolUse'),
      ),
    one: reply('One.'),
    two: reply('Two.'),
    'one edited': reply('Edited.'),
  })

  const queue = (id: ThreadId, text: string, inputId: InputId) =>
    server.rpc.SubmitThreadInput({ id, inputId, text, steers: true, delivery: 'FollowUp' })

  const change = (
    id: ThreadId,
    item: InputId,
    inputId: string,
    request: ChangeQueuedMessage['change'],
  ) => server.rpc.ChangeQueuedMessage({ id, item, inputId: InputId.make(inputId), change: request })

  const started = (id: ThreadId) =>
    pollUntil(project.store.read(id), (events) =>
      events.some(({ _tag }) => _tag === 'ItemCompleted' || _tag === 'InputAccepted'),
    )

  const delivered = (id: ThreadId) =>
    Effect.map(project.store.read(id), (events) => {
      const texts = new Map(
        tagged(events, 'InputQueued').map(({ inputId, text }) => [inputId, text]),
      )

      return tagged(events, 'InputAccepted').map(({ inputId }) => texts.get(inputId))
    })

  return { ...server, project, release, queue, change, started, delivered }
})

test.each(['thread', 'side chat'])(
  'a stopped %s holds its queue until a message is sent now',
  (kind) =>
    run(
      Effect.gen(function* () {
        const { create, rpc, project, queue, change, started, delivered } = yield* queueServer
        const parent = yield* create('Work')

        yield* started(parent)

        const id =
          kind === 'thread' ? parent : yield* rpc.StartSideChat(ask(parent, 'side', 'Work'))

        const running = yield* started(id)
        const runId = tagged(running, 'InputAccepted').at(-1)?.runId

        yield* queue(id, 'one', first)

        yield* queue(id, 'two', second)

        expect(yield* change(id, second, 'move', { _tag: 'Move', before: first })).toBe('Changed')

        if (runId === undefined) {
          return yield* Effect.die('The run did not start.')
        }

        yield* rpc.CancelThreadRun({ id, runId })

        const held = yield* pollUntil(
          rpc.GetThread({ id }),
          (detail) => detail.status !== 'Running',
        )

        expect(held.queueHeld).toBe(true)

        expect(
          queuedTexts(held)
            .map(({ text }) => text)
            .toSorted(),
        ).toEqual(['one', 'two'])

        expect(
          yield* change(id, first, 'edit', { _tag: 'Edit', version: first, text: 'one edited' }),
        ).toBe('Changed')

        expect(yield* delivered(id)).toEqual(['Work'])
        expect(yield* change(id, first, 'send', { _tag: 'Send' })).toBe('Changed')

        yield* pollUntil(delivered(id), (texts) => texts.length === 3)

        expect(yield* delivered(id)).toEqual(['Work', 'one edited', 'two'])
        expect(yield* change(id, first, 'late', { _tag: 'Remove' })).toBe('Gone')
        expect(tagged(yield* project.store.read(id), 'RunCancelled')).toHaveLength(1)
      }),
    ),
)

test('a completed run delivers the queue in order, one run per message', () =>
  run(
    Effect.gen(function* () {
      const { create, project, queue, release, started, delivered } = yield* queueServer
      const id = yield* create('Finish')

      yield* started(id)

      yield* queue(id, 'one', first)

      yield* queue(id, 'two', second)

      yield* Deferred.succeed(release, undefined)

      yield* pollUntil(delivered(id), (texts) => texts.length === 3)

      expect(yield* delivered(id)).toEqual(['Finish', 'one', 'two'])

      const runs = tagged(yield* project.store.read(id), 'InputAccepted').map(({ runId }) => runId)

      expect(new Set(runs).size).toBe(3)
    }),
  ))

test('an open question keeps the queue, and a queued message cannot answer it', () =>
  run(
    Effect.gen(function* () {
      const { create, rpc, project, queue, change } = yield* queueServer
      const id = yield* create('Ask')

      yield* pollUntil(rpc.GetThread({ id }), (detail) => detail.pendingQuestion !== undefined)

      yield* queue(id, 'one', first)

      expect(yield* change(id, first, 'send', { _tag: 'Send' })).toBe('QuestionOpen')

      const detail = yield* rpc.GetThread({ id })

      expect(detail.pendingQuestion).toBeDefined()
      expect(queuedTexts(detail).map(({ text }) => text)).toEqual(['one'])
      expect(tagged(yield* project.store.read(id), 'QuestionAnswered')).toEqual([])
    }),
  ))

test.each([
  ['completed', { _tag: 'RunEnded' }, ['Finish', 'one']],
  ['stopped', { _tag: 'RunCancelled' }, ['Finish']],
] as const)('after a restart, the queue behind a %s run ends as %p', (_, end, expected) =>
  run(
    Effect.gen(function* () {
      const { create, project, execution, release, settled, started, delivered } =
        yield* queueServer

      const id = yield* create('Finish')

      yield* started(id)

      yield* Deferred.succeed(release, undefined)

      yield* settled(id)

      const events = yield* project.store.read(id)
      const input = tagged(events, 'InputQueued')[0]
      const ended = tagged(events, 'RunEnded')[0]

      if (!input || !ended) {
        return yield* Effect.die('The first run did not end.')
      }

      const { sequence: _sequence, recordedAt: _recordedAt, ...fields } = input

      yield* project.store.append(id, {
        ...fields,
        inputId: first,
        text: 'one',
        delivery: 'FollowUp',
        queue: { item: first, version: first, position: 1 },
      })

      yield* project.store.append(id, { ...end, runId: ended.runId })

      yield* resumeWaitingQueues(project.database, execution)

      expect(execution.agentBusy(id)).toBe(expected.length > 1)

      yield* pollUntil(delivered(id), (texts) => texts.length === expected.length)

      expect(yield* delivered(id)).toEqual([...expected])
    }),
  ),
)
