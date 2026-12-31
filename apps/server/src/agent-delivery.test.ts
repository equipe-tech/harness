import { expect, test } from 'bun:test'

import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Stream } from 'effect'

import {
  hold,
  responseEnded,
  scriptedProvider,
  stop,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { accepted, deliveryFixture, queued } from './agent-delivery.fixture.ts'
import { run } from './scenario.test-utils.ts'
import { sent } from './thread-requests.events.fixture.ts'

const { inputId, origin, text } = queued
const { runId } = accepted
const human = InputId.make('human')

const user = {
  _tag: 'InputQueued',
  text: 'My task',
  inputId: human,
  delivery: 'Interrupt',
  attachments: [],
  mentions: [],
} as const

test('authorizes under ownership on fresh input and receipt replay without waking twice', async () => {
  const provider = scriptedProvider([stop])

  await run(
    Effect.gen(function* () {
      const { submit, authorize, released, events, execution, id } =
        yield* deliveryFixture(provider)

      const deny = authorize.pipe(Effect.andThen(new WorkspaceError({ reason: 'Unauthorized' })))

      expect((yield* Effect.flip(submit(deny))).reason).toBe('Unauthorized')

      yield* released

      expect(yield* events).toEqual([])

      yield* submit(authorize)

      yield* released

      const saved = yield* events

      expect(saved.slice(0, 2)).toMatchObject([queued, { _tag: 'InputAccepted', inputId }])
      expect((yield* Effect.flip(submit(deny))).reason).toBe('Unauthorized')

      yield* released

      yield* submit(authorize)

      yield* released

      const spoof = yield* Effect.flip(execution.submit({ id, inputId, text }))

      expect(spoof.reason).toBe('InvalidInput')
      expect(yield* events).toEqual(saved)
      expect(provider.requests).toHaveLength(1)
      expect(provider.requestAt(0).messages.at(-1)).toMatchObject({ _tag: 'RunNote', origin })
    }),
  )
})

test('refuses delivery to an active owner and only cancels the live request by its input', async () => {
  const entered = Deferred.makeUnsafe<void>()
  const provider = scriptedProvider([() => hold(entered)])

  await run(
    Effect.gen(function* () {
      const { submit, cancel, events, released } = yield* deliveryFixture(provider)

      yield* submit()

      yield* Deferred.await(entered)

      expect((yield* Effect.flip(submit())).reason).toBe('Busy')

      yield* cancel(human)

      expect((yield* events).at(-1)?._tag).not.toBe('RunCancelled')

      yield* cancel()

      yield* released

      expect((yield* events).at(-1)).toMatchObject({
        _tag: 'RunCancelled',
        runId: provider.requestAt(0).runId,
      })
    }),
  )
})

test('does not resume a paused run, answer a question or start queued user work', async () => {
  const provider = scriptedProvider([])

  await run(
    Effect.gen(function* () {
      const { submit, events, append, released, resume } = yield* deliveryFixture(provider)
      const busy = () => Effect.flip(submit(Effect.die('Unexpected admission')))

      yield* append([user])

      expect((yield* busy()).reason).toBe('Busy')

      yield* released

      yield* append([{ ...accepted, inputId: human }])

      expect((yield* busy()).reason).toBe('Busy')

      yield* released

      yield* append([{ _tag: 'RunPaused', runId, reason: 'RateLimited', message: 'Paused' }])

      expect((yield* busy()).reason).toBe('Busy')

      yield* released

      yield* resume

      yield* released

      yield* append([
        {
          _tag: 'QuestionAsked',
          runId,
          toolCallId: ToolCallId.make('question'),
          questions: [{ question: 'Where?', field: 'ShortText', options: [] }],
        },
      ])

      expect((yield* busy()).reason).toBe('Busy')

      yield* released

      expect((yield* events).map(({ _tag }) => _tag)).toEqual([
        'InputQueued',
        'InputAccepted',
        'RunPaused',
        'QuestionAsked',
      ])

      expect(provider.requests).toHaveLength(0)
    }),
  )
})

const outcome = (name: string) => ({
  inputId: InputId.make('outcome:' + name),
  text: name,
  origin: { ...origin, request: InputId.make(name), kind: 'Outcome' as const },
})

test('a batch with an outcome that already ran retries instead of dropping the new one', async () => {
  const provider = scriptedProvider([stop])

  await run(
    Effect.gen(function* () {
      const { append, events, id, released, submitAgent } = yield* deliveryFixture(provider)

      yield* append([
        user,
        { ...accepted, inputId: human },
        sent(runId, ThreadId.make('peer'), 'first'),
        sent(runId, ThreadId.make('peer'), 'second'),
        { ...queued, ...outcome('first') },
        { ...accepted, inputId: outcome('first').inputId },
        { _tag: 'RunEnded', runId },
      ])

      const batch = submitAgent(id, [outcome('second'), outcome('first')], Effect.void)

      expect((yield* Effect.flip(batch)).reason).toBe('Busy')

      yield* released

      yield* submitAgent(id, [outcome('second')], Effect.void)

      yield* released

      expect((yield* events).filter((event) => event._tag === 'InputAccepted')).toHaveLength(3)
      expect(provider.requests).toHaveLength(1)
    }),
  )
})

test('withdraws only the queued request and refuses its replay', async () => {
  await run(
    Effect.gen(function* () {
      const { events, append, cancel, submit } = yield* deliveryFixture(scriptedProvider([]))

      yield* append([queued, user])

      yield* cancel(human)

      yield* cancel()

      yield* cancel()

      expect((yield* Effect.flip(submit())).reason).toBe('InvalidInput')
      expect(yield* events).toMatchObject([queued, user, { _tag: 'InputWithdrawn', inputId }])
    }),
  )
})

test('cancels a saved request but never its replacement or an outcome', async () => {
  await run(
    Effect.gen(function* () {
      const { events, append, cancel } = yield* deliveryFixture(scriptedProvider([]))

      yield* append([queued, accepted])

      yield* cancel()

      expect((yield* events).at(-1)).toMatchObject({ _tag: 'RunCancelled', runId })

      const replacement = RunId.make('replacement')
      const notice = InputId.make('notice')

      yield* append([
        user,
        { ...accepted, inputId: human, runId: replacement },
        { ...queued, inputId: notice, origin: { ...origin, kind: 'Outcome' } },
      ])

      const saved = yield* events

      yield* cancel()

      yield* cancel(human)

      yield* cancel(notice)

      expect(yield* events).toEqual(saved)
    }),
  )
})

test('does not cancel the requested run once a user has answered its question', async () => {
  const entered = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () =>
      Stream.make(
        toolCall('ask', 'place', { questions: [{ question: 'Where?' }] }),
        responseEnded('ToolUse'),
      ),
    () => hold(entered),
  ])

  await run(
    Effect.gen(function* () {
      const { submit, id, execution, cancel, events, released } = yield* deliveryFixture(provider)

      yield* submit()

      yield* released

      yield* execution.submit({ id, inputId: human, text: 'London' })

      yield* Deferred.await(entered)

      yield* cancel()

      const saved = yield* events

      expect(provider.requestAt(1).runId).toBe(provider.requestAt(0).runId)
      expect(saved.some((event) => event._tag === 'QuestionAnswered')).toBe(true)
      expect(saved.some((event) => event._tag === 'RunCancelled')).toBe(false)

      yield* execution.cancel(id, provider.requestAt(0).runId)
    }),
  )
})

test('leaves a saved request alone after queued or accepted user steering', async () => {
  await run(
    Effect.gen(function* () {
      const { events, append, cancel } = yield* deliveryFixture(scriptedProvider([]))

      yield* append([queued, accepted, user])

      yield* cancel()

      expect((yield* events).at(-1)).toMatchObject(user)

      yield* append([{ ...accepted, inputId: human }])

      yield* cancel()

      expect((yield* events).at(-1)).toMatchObject({ ...accepted, inputId: human })
    }),
  )
})

test('a normal send cannot drain a stranded agent input before its authorized recovery', async () => {
  const provider = scriptedProvider([stop, stop])

  await run(
    Effect.gen(function* () {
      const { events, append, execution, id, submit, released, authorize } =
        yield* deliveryFixture(provider)

      yield* append([queued])

      yield* execution.submit({ id, inputId: human, text: 'First' })

      yield* released

      expect(provider.requests).toHaveLength(1)

      yield* submit(authorize)

      yield* released

      expect(provider.requestAt(1).messages.at(-1)).toMatchObject({ _tag: 'RunNote', origin })
      expect((yield* events).filter((event) => event._tag === 'InputQueued')).toHaveLength(2)
    }),
  )
})

test('a missing checkout pauses a parked coordinator once and suppresses later automatic wakes', () =>
  run(
    Effect.gen(function* () {
      const provider = scriptedProvider([])

      const { append, events, released, resume, cwd, fs } = yield* deliveryFixture(provider, {
        allowed: () => Effect.succeed('Requests'),
        execute: () => Effect.succeed('pending'),
      })

      const toolCallId = ToolCallId.make('wait')

      yield* append([
        user,
        { ...accepted, inputId: human },
        {
          _tag: 'ItemCompleted',
          runId,
          responseId: ResponseId.make('waiting'),
          item: {
            _tag: 'ToolCall',
            toolCallId,
            name: 'wait_thread',
            arguments: { request: 'check' },
          },
        },
        { _tag: 'ToolCallStarted', runId, toolCallId },
      ])

      yield* fs.remove(cwd, { recursive: true })

      expect((yield* Effect.flip(resume)).reason).toBe('WorkingDirectoryMissing')

      yield* released

      yield* resume

      yield* released

      expect((yield* events).filter((event) => event._tag === 'RunPaused')).toMatchObject([
        { runId, reason: 'InvalidRequest' },
      ])

      expect(provider.requests).toHaveLength(0)
    }),
  ))
