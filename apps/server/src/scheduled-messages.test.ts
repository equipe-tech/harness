import { expect, test } from 'bun:test'

import { ProviderError } from '@harness/agent-loop/model-provider'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { MessageSchedule } from '@harness/contracts/scheduled-message'
import type { ScheduledMessage, ScheduledMessageChange } from '@harness/contracts/scheduled-message'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { hold, scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { archive, pollUntil, reply, startedInput, tagged } from './scenario.test-utils.ts'
import {
  everyMinute,
  messageId,
  minute,
  noon,
  reaches,
  scheduledProject,
  tick,
  timedRun,
} from './scheduled-messages.fixture.ts'

const status = (message: ScheduledMessage | undefined) => message?.last?.status
const waits = (on: string) => (message: ScheduledMessage | undefined) => message?.waiting?.on === on
const soon = { _tag: 'Once', at: noon + minute } as const
const daily = { _tag: 'Daily', time: '12:30', weekdays: [] } as const
const runId = RunId.make('working')
const working = startedInput(InputId.make('work'), runId)

const edit = (change: ScheduledMessageChange) => ({ id: messageId, change })

test('a one-time message is sent once through its receipt and leaves the list when its run ends', () =>
  timedRun(
    Effect.gen(function* () {
      const { boot, plan, prompts, events } = yield* scheduledProject()

      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* boot

          yield* server.schedule(plan(soon))

          yield* server.schedule(plan(soon, 'A repeated request'))

          yield* TestClock.adjust(minute - 1)

          expect(yield* prompts).toEqual([])

          yield* tick

          yield* reaches(server, (message) => status(message) === 'Sent')

          yield* TestClock.withLive(
            pollUntil(events, (saved) => tagged(saved, 'RunEnded').length === 1),
          )

          yield* tick

          yield* reaches(server, (message) => message === undefined)
        }),
      )

      yield* boot

      yield* TestClock.adjust('1 hour')

      expect(yield* prompts).toEqual(['Check the build'])

      expect(tagged(yield* events, 'InputQueued')[0]?.inputId).toBe(
        InputId.make(`scheduled:${messageId}:${noon + minute}`),
      )
    }),
  ))

test.each([
  ['a daily message past its grace is skipped and reported', daily, 41, [], 'Failed', 'Missed'],
  ['a daily message inside its grace is sent', daily, 39, ['Check the build'], 'Sent', null],
  [
    'an interval sends one message for all its missed slots',
    everyMinute,
    600,
    ['Check the build'],
    'Sent',
    null,
  ],
  ['a one-time message is sent late', soon, 600, ['Check the build'], 'Sent', null],
] as const)('after the server was off, %s', (_, schedule, minutes, sent, last, failure) =>
  timedRun(
    Effect.gen(function* () {
      const { boot, plan, prompts } = yield* scheduledProject(
        scriptedProvider([() => Stream.never]),
      )

      yield* Effect.scoped(Effect.flatMap(boot, (server) => server.schedule(plan(schedule))))

      const now = noon + minutes * minute

      yield* TestClock.setTime(now)

      const server = yield* boot
      const message = yield* reaches(server, (found) => status(found) === last)

      expect(yield* prompts).toEqual([...sent])
      expect(message?.last?.failure).toBe(failure)

      expect((message?.nextAt ?? now + 1) > now).toBe(true)
    }),
  ),
)

test.each(['before', 'after'] as const)(
  'a crash %s the message reached the thread neither loses nor repeats it',
  (moment) =>
    timedRun(
      Effect.gen(function* () {
        const { boot, plan, prompts, query, seed, events } = yield* scheduledProject()
        const slot = noon + minute
        const inputId = InputId.make(`scheduled:${messageId}:${slot}`)

        yield* Effect.scoped(Effect.flatMap(boot, (server) => server.schedule(plan(everyMinute))))

        yield* query(
          'UPDATE scheduled_messages SET delivery = ?, next_at = ?',
          JSON.stringify({ slot, inputId, text: 'Check the build', mentions: [] }),
          slot + minute,
        )

        if (moment === 'after') {
          yield* seed([
            {
              _tag: 'InputQueued',
              inputId,
              text: 'Check the build',
              delivery: 'Interrupt',
              attachments: [],
              mentions: [],
            },
          ])
        }

        yield* TestClock.setTime(slot + 1000)

        const server = yield* boot

        yield* reaches(server, (message) => status(message) === 'Sent')

        yield* TestClock.withLive(
          pollUntil(events, (saved) => tagged(saved, 'RunEnded').length === 1),
        )

        expect(yield* prompts).toEqual(['Check the build'])
      }),
    ),
)

test('a busy thread collects one message, which is sent when its run ends', () =>
  timedRun(
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()

      const provider = scriptedProvider([
        () =>
          Stream.fromEffect(
            Deferred.succeed(ready, undefined).pipe(Effect.andThen(Deferred.await(finish))),
          ).pipe(Stream.drain, Stream.concat(reply('First.')())),
        reply('Second.'),
      ])

      const { boot, plan, prompts, id, events } = yield* scheduledProject(provider)
      const server = yield* boot

      yield* server.execution.submit({ id, inputId: InputId.make('user'), text: 'Work' })

      yield* Deferred.await(ready)

      yield* server.schedule(plan(everyMinute))

      yield* TestClock.adjust(5 * minute)

      const waiting = yield* reaches(server, waits('Running'))

      expect(yield* prompts).toEqual(['Work'])
      expect(waiting?.waiting?.since).toBe(noon + minute)
      expect(waiting?.nextAt).toBe(noon + 6 * minute)

      yield* Deferred.succeed(finish, undefined)

      yield* TestClock.withLive(
        pollUntil(
          events,
          (saved) => tagged(saved, 'RunEnded').length === 1 && !server.execution.agentBusy(id),
        ),
      )

      yield* tick

      yield* reaches(server, (message) => status(message) === 'Sent')

      expect(yield* prompts).toEqual(['Work', 'Check the build'])
    }),
  ))

const question: ThreadEventData = {
  _tag: 'QuestionAsked',
  runId,
  toolCallId: ToolCallId.make('ask'),
  questions: [{ question: 'Which branch?', field: 'ShortText', options: [] }],
}

const limited: ThreadEventData = {
  _tag: 'RunPaused',
  runId,
  reason: 'UsageLimitReached',
  message: 'Limited.',
}

test.each([
  ['Question', question],
  ['UsageLimit', limited],
] as const)('a thread stopped on %s keeps the message waiting', (on, stop) =>
  timedRun(
    Effect.gen(function* () {
      const { boot, plan, prompts, seed, events } = yield* scheduledProject()

      yield* seed([...working, stop])

      const server = yield* boot

      yield* server.schedule(plan(everyMinute))

      yield* TestClock.adjust(2 * minute)

      yield* reaches(server, waits(on))

      expect(yield* prompts).toEqual(['Start'])
      expect(tagged(yield* events, 'QuestionAnswered')).toEqual([])

      yield* server.change(edit({ _tag: 'SetEnabled', enabled: false }))

      yield* seed([{ _tag: 'RunCancelled', runId }])

      yield* tick

      const paused = yield* reaches(server, () => true)

      expect(paused).toMatchObject({ enabled: false, nextAt: null, waiting: null, last: null })
      expect(yield* prompts).toEqual(['Start'])
    }),
  ),
)

test('a run that failed for another reason does not hold the message', () =>
  timedRun(
    Effect.gen(function* () {
      const { boot, plan, prompts, seed } = yield* scheduledProject()

      yield* seed([
        ...working,
        { _tag: 'RunPaused', runId, reason: 'ProviderUnavailable', message: 'Down.' },
      ])

      const server = yield* boot

      yield* server.schedule(plan(soon))

      yield* TestClock.adjust(minute)

      yield* reaches(server, (message) => status(message) === 'Sent')

      expect(yield* prompts).toEqual(['Start', 'Check the build'])
    }),
  ))

test('an archived thread refuses each message and takes them again after it is restored', () =>
  timedRun(
    Effect.gen(function* () {
      const { boot, plan, prompts, database, id, catalog } = yield* scheduledProject()
      const server = yield* boot

      yield* server.schedule(plan(everyMinute))

      yield* archive(database, id)

      yield* TestClock.adjust(minute)

      const refused = yield* reaches(server, (message) => status(message) === 'Failed')

      expect(refused).toMatchObject({ enabled: true, last: { failure: 'Archived' } })
      expect(yield* prompts).toEqual([])

      yield* Context.get(catalog, ThreadCatalog).archives.unarchive(id)

      yield* TestClock.adjust(minute)

      yield* reaches(server, (message) => status(message) === 'Sent')
    }),
  ))

test('deleting the thread deletes its scheduled messages', () =>
  timedRun(
    Effect.gen(function* () {
      const { boot, plan, id, catalog } = yield* scheduledProject()
      const server = yield* boot
      const { deletions } = Context.get(catalog, ThreadCatalog)

      yield* server.schedule(plan(everyMinute))

      yield* deletions.remove(id, yield* deletions.snapshot(id), null)

      expect((yield* server.list).messages).toEqual([])
    }),
  ))

test.each([
  ['the folder is gone', 'Checkout'],
  ['the model is gone', 'Settings'],
] as const)('a message that cannot be sent fails without a repeat: %s', (_, failure) =>
  timedRun(
    Effect.gen(function* () {
      const { boot, plan, prompts, fs, cwd, query } = yield* scheduledProject()
      const server = yield* boot

      yield* server.schedule(plan(everyMinute))

      yield* failure === 'Checkout'
        ? fs.remove(cwd, { recursive: true })
        : query('UPDATE threads SET model = ?', 'retired')

      yield* TestClock.adjust(minute)

      const failed = yield* reaches(server, (message) => status(message) === 'Failed')

      expect(failed).toMatchObject({
        enabled: true,
        nextAt: noon + 2 * minute,
        waiting: null,
        last: { failure },
      })

      expect(yield* prompts).toEqual([])
    }),
  ),
)

test('a run that fails because its account is gone is reported and the next message is still sent', () =>
  timedRun(
    Effect.gen(function* () {
      const gone = new ProviderError({ reason: 'AccountChanged', message: 'Account removed.' })
      const provider = scriptedProvider([() => Stream.fail(gone), reply('Done.')])
      const { boot, plan, prompts } = yield* scheduledProject(provider)
      const server = yield* boot

      yield* server.schedule(plan(everyMinute))

      yield* TestClock.adjust(minute)

      yield* reaches(server, (message) => status(message) === 'Sent')

      yield* TestClock.adjust(30_000)

      expect(yield* reaches(server, (message) => status(message) === 'Failed')).toMatchObject({
        enabled: true,
        nextAt: noon + 2 * minute,
        last: { failure: 'RunFailed' },
      })

      yield* TestClock.adjust(30_000)

      yield* reaches(server, (message) => status(message) !== 'Failed')

      expect(yield* prompts).toEqual(['Check the build', 'Check the build'])
    }),
  ))

test('a run that the user stops is reported and the schedule stays on', () =>
  timedRun(
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>()

      const { boot, plan, events, id } = yield* scheduledProject(
        scriptedProvider([() => hold(ready)]),
      )

      const server = yield* boot

      yield* server.schedule(plan(everyMinute))

      yield* TestClock.adjust(minute)

      yield* Deferred.await(ready)

      yield* reaches(server, (message) => status(message) === 'Sent')

      const [accepted] = tagged(yield* events, 'InputAccepted')

      yield* server.execution.cancel(id, accepted?.runId ?? runId)

      yield* tick

      expect(yield* reaches(server, (message) => status(message) === 'Failed')).toMatchObject({
        enabled: true,
        last: { failure: 'Stopped' },
      })
    }),
  ))

test('two clients that change one message keep the pause, the last text and the removal', () =>
  timedRun(
    Effect.gen(function* () {
      const { boot, plan } = yield* scheduledProject()
      const server = yield* boot

      const text = (value: string) =>
        edit({ _tag: 'Edit' as const, content: { text: value, mentions: [] } })

      yield* server.schedule(plan(everyMinute))

      yield* TestClock.adjust(30_000)

      yield* server.change(text('From the first client'))

      expect((yield* server.list).messages[0]?.nextAt).toBe(noon + minute)

      yield* server.change(edit({ _tag: 'SetEnabled', enabled: false }))

      yield* server.change(text('From the second client'))

      expect((yield* server.list).messages[0]).toMatchObject({
        text: 'From the second client',
        enabled: false,
        nextAt: null,
      })

      yield* server.change(edit({ _tag: 'Remove' }))

      yield* server.change(edit({ _tag: 'Remove' }))

      expect(yield* server.change(text('Too late')).pipe(Effect.flip)).toMatchObject({
        reason: 'NotFound',
      })

      expect((yield* server.list).messages).toEqual([])
    }),
  ))

test('sending now works on a paused message and refuses a second one while it waits', () =>
  timedRun(
    Effect.gen(function* () {
      const { boot, plan, prompts, seed } = yield* scheduledProject()
      const server = yield* boot
      const now = edit({ _tag: 'SendNow' as const })

      yield* server.schedule(plan({ _tag: 'Once', at: noon + 60 * minute }))

      yield* server.change(edit({ _tag: 'SetEnabled', enabled: false }))

      yield* seed(working)

      yield* server.change(now)

      yield* reaches(server, waits('Running'))

      expect(yield* server.change(now).pipe(Effect.flip)).toMatchObject({ reason: 'Busy' })

      yield* seed([{ _tag: 'RunEnded', runId }])

      yield* tick

      yield* reaches(server, (message) => status(message) === 'Sent')

      yield* tick

      const kept = yield* reaches(server, (message) => status(message) === 'Completed')

      expect(kept).toMatchObject({ enabled: false, nextAt: null })
      expect(yield* prompts).toEqual(['Start', 'Check the build'])
    }),
  ))

test('a schedule in the past, an unknown thread and a mention that does not fit are refused', () =>
  timedRun(
    Effect.gen(function* () {
      const { boot, plan } = yield* scheduledProject()
      const server = yield* boot
      const file = { start: 0, end: 5, target: { _tag: 'File', path: 'a.ts' } } as const

      const reasons = yield* Effect.forEach(
        [
          plan({ _tag: 'Once', at: noon }),
          plan(everyMinute, 'Hi', ThreadId.make('missing')),
          { ...plan(everyMinute, 'Hello'), mentions: [file] },
        ],
        (request) => server.schedule(request).pipe(Effect.flip),
      )

      expect(reasons.map(({ reason }) => reason)).toEqual([
        'InvalidInput',
        'NotFound',
        'InvalidInput',
      ])

      expect((yield* server.list).messages).toEqual([])

      expect(Schema.is(MessageSchedule)({ _tag: 'Interval', everyMs: minute - 1 })).toBe(false)
    }),
  ))
