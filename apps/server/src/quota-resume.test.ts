import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ProviderError } from '@harness/agent-loop/model-provider'
import { ObjectiveId } from '@harness/contracts/board'
import { InputId, NoticeId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import {
  assistantText,
  hold,
  scriptedProvider,
  stubModel,
  withOtherProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { gate } from './pull-request.fixture.ts'
import {
  answer,
  available,
  blocked,
  fixture,
  inputId,
  limited,
  recover,
  refreshed,
  runId,
  schedule,
  work,
} from './quota-resume.fixture.ts'
import { pollUntil, run } from './scenario.test-utils.ts'

test('identifies the sole blocking quota window of a scheduled pause', () =>
  run(
    Effect.gen(function* () {
      const { start, seed, request, detail } = yield* fixture(() =>
        Effect.succeed({ accounts: [{ ...work, windows: [blocked] }] }),
      )

      yield* seed

      const execution = yield* start

      yield* execution.setQuotaResume(request)

      expect((yield* detail).quotaResume?.schedule).toMatchObject({ window: 300, resetsAt: 2000 })
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test.each([
  ['Thread', undefined],
  ['SideChat', { access: 'ReadOnly' }],
] as const)(
  'recovers one opt-in after restart and resumes the bound run without another user input: %s',
  (kind, sideChat) =>
    run(
      Effect.gen(function* () {
        const forced: Array<boolean> = []

        const { start, seed, detail, events, request, provider, reader } = yield* fixture(
          (force) =>
            Effect.sync(() => {
              forced.push(force === true)

              return force ? refreshed : limited
            }),
          undefined,
          undefined,
          kind,
        )

        yield* seed

        expect((yield* detail).sideChat).toEqual(sideChat)

        yield* Effect.scoped(
          Effect.gen(function* () {
            const execution = yield* start

            expect((yield* detail).quotaResume).toEqual({ account: 'work', runId, stopSequence: 4 })

            const before = yield* reader.revision(request.id)

            yield* execution.setQuotaResume(request)

            expect(yield* reader.revision(request.id)).not.toEqual(before)

            expect(yield* execution.setQuotaResume(request).pipe(Effect.flip)).toMatchObject({
              reason: 'InvalidInput',
            })

            yield* TestClock.setTime(1999)

            expect(provider.requests).toHaveLength(0)
          }),
        )

        expect((yield* detail).quotaResume?.schedule?.resetsAt).toBe(2000)

        yield* TestClock.setTime(2500)

        yield* start

        const history = yield* TestClock.withLive(
          pollUntil(events, (saved) => saved.at(-1)?._tag === 'RunEnded'),
        )

        expect(forced).toEqual([false, false, true])
        expect(provider.requests).toHaveLength(1)

        expect(provider.requestAt(0)).toMatchObject({
          runId: 'limited',
          account: { value: 'work' },
        })

        expect(history.filter(({ _tag }) => _tag === 'InputQueued')).toHaveLength(1)
        expect((yield* detail).quotaResume).toBeUndefined()
      }).pipe(Effect.provide(TestClock.layer())),
    ),
)

test('restores an interrupted claim until the bound run commits its first event', () =>
  run(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const committed = yield* Deferred.make<void>()

      const provider = scriptedProvider([
        () => hold(entered),
        () => Stream.concat(Stream.make(assistantText('Continued.')), hold(committed)),
      ])

      const { start, seed, request, target, detail, events, database } = yield* fixture(
        recover,
        provider,
      )

      yield* seed

      const before = yield* events
      using db = new Database(database)
      const jobs = Effect.sync(() => db.query('SELECT thread_id FROM thread_quota_resumes').all())

      const token = yield* Effect.scoped(
        Effect.gen(function* () {
          const execution = yield* start

          yield* execution.setQuotaResume(request)

          const saved = (yield* detail).quotaResume?.schedule?.token ?? ''

          yield* TestClock.setTime(2000)

          yield* Deferred.await(entered)

          expect(yield* events).toEqual(before)

          expect(yield* jobs).toEqual([{ thread_id: target.id }])

          const cancel = execution.setQuotaResume({
            ...target,
            change: { _tag: 'Cancel', token: saved },
          })

          expect(yield* Effect.flip(cancel)).toMatchObject({ reason: 'Busy' })

          return saved
        }),
      )

      expect((yield* detail).quotaResume?.schedule).toEqual({ token, resetsAt: 2000 })

      yield* start

      yield* Deferred.await(committed)

      expect((yield* events).at(-1)).toMatchObject({ _tag: 'ItemCompleted', runId: 'limited' })
      expect(provider.requests).toHaveLength(2)
      expect(provider.requestAt(1)).toMatchObject({ runId: 'limited', account: { value: 'work' } })
      expect(yield* TestClock.withLive(pollUntil(jobs, (rows) => rows.length === 0))).toEqual([])
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('retries a claimed schedule when storage rejects all progress', () =>
  run(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()

      const provider = scriptedProvider([
        () => Stream.unwrap(Deferred.succeed(entered, undefined).pipe(Effect.as(answer()))),
        answer,
      ])

      const { start, seed, request, database, detail, events } = yield* fixture(recover, provider)

      yield* seed

      using db = new Database(database)

      db.run(`CREATE TRIGGER reject_progress BEFORE INSERT ON thread_events
        BEGIN SELECT RAISE(ABORT, 'rejected'); END`)

      const execution = yield* start

      yield* execution.setQuotaResume(request)

      yield* TestClock.setTime(2000)

      yield* Deferred.await(entered)

      const paused = yield* TestClock.withLive(
        pollUntil(detail, (thread) => thread.quotaResume !== undefined),
      )

      expect(paused.quotaResume?.schedule?.resetsAt).toBe(2000)

      db.run('DROP TRIGGER reject_progress')

      yield* TestClock.adjust('1 minute')

      yield* TestClock.withLive(pollUntil(events, (history) => history.at(-1)?._tag === 'RunEnded'))

      expect(provider.requests).toHaveLength(2)
      expect(provider.requestAt(1).runId).toBe(runId)
    }).pipe(Effect.provide(TestClock.layer())),
  ))

const heldCheck = Effect.gen(function* () {
  const check = yield* gate

  const paused = yield* fixture((force) =>
    force ? Effect.as(check.wait, refreshed) : Effect.succeed(limited),
  )

  return { ...paused, check }
})

test('cancelling during a forced check revokes the durable claim and leaves the pause intact', () =>
  run(
    Effect.gen(function* () {
      const { start, seed, detail, events, request, target, provider, check } = yield* heldCheck

      yield* seed

      const execution = yield* start

      yield* execution.setQuotaResume(request)

      const previous = (yield* detail).quotaResume?.schedule?.token ?? ''

      const cancelPrevious = execution.setQuotaResume({
        ...target,
        change: { _tag: 'Cancel', token: previous },
      })

      yield* cancelPrevious

      yield* execution.setQuotaResume(request)

      expect(yield* cancelPrevious.pipe(Effect.flip)).toMatchObject({ reason: 'InvalidInput' })

      const token = (yield* detail).quotaResume?.schedule?.token ?? ''

      yield* TestClock.setTime(2000)

      yield* Deferred.await(check.entered)

      yield* execution.setQuotaResume({ ...target, change: { _tag: 'Cancel', token } })

      yield* Deferred.succeed(check.released, undefined)

      expect((yield* detail).quotaResume).toEqual({ account: 'work', runId, stopSequence: 4 })
      expect((yield* events).at(-1)?._tag).toBe('RunPaused')
      expect(provider.requests).toHaveLength(0)
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test.each(['new pause', 'archive', 'cancel'] as const)(
  'discards a pending wake when a slow refresh races with %s',
  (change) =>
    run(
      Effect.gen(function* () {
        const { start, seed, store, target, request, provider, database, events, check } =
          yield* heldCheck

        yield* seed

        const execution = yield* start

        yield* execution.setQuotaResume(request)

        yield* TestClock.setTime(2000)

        yield* Deferred.await(check.entered)

        using db = new Database(database)

        switch (change) {
          case 'new pause':
            yield* store.append(target.id, {
              _tag: 'RunPaused',
              runId,
              reason: 'UsageLimitReached',
              message: 'Newer pause.',
            })

            break
          case 'archive':
            db.run('UPDATE threads SET archived_at = 2000 WHERE id = ?', [target.id])

            break
          case 'cancel':
            yield* execution.cancel(target.id, runId)

            break
        }

        const before = yield* events
        const inbox = yield* execution.changes.subscribe(target.id)

        yield* Deferred.succeed(check.released, undefined)

        yield* inbox.take.pipe(Effect.repeat({ until: (changes) => changes.has('Interactive') }))

        yield* execution.working.pipe(
          Stream.filter((working) => !working),
          Stream.runHead,
        )

        expect(db.query('SELECT thread_id FROM thread_quota_resumes').all()).toEqual([])
        expect(yield* events).toEqual(before)
        expect(provider.requests).toHaveLength(0)

        expect(yield* execution.setQuotaResume(request).pipe(Effect.result)).toMatchObject({
          _tag: 'Failure',
        })
      }).pipe(Effect.provide(TestClock.layer())),
    ),
)

test('retires a removed secondary window but waits for the extended primary window', () =>
  run(
    Effect.gen(function* () {
      const provider = scriptedProvider([
        () => Stream.fail(new ProviderError({ reason: 'UsageLimitReached', message: 'Limited.' })),
        answer,
      ])

      let checks = 0
      const extended = { ...available, usedPercent: 100, resetsAt: 5000 }
      const renewed = { ...available, observedAt: 5000 }

      const { start, detail, events, target } = yield* fixture(
        (force) =>
          Effect.sync(() => {
            if (!force) {
              return limited
            }

            checks++

            const reading = checks === 1 ? extended : renewed

            const health = {
              status: 'Ready' as const,
              checkedAt: reading.observedAt,
              ...(checks === 1 && { soleWindowMinutes: 60 }),
            }

            return { accounts: [{ ...work, health, windows: [{ ...reading, window: 60 }] }] }
          }),
        provider,
      )

      const execution = yield* start
      const { id } = target

      yield* execution.submit({ id, inputId, text: 'Work' })

      const paused = yield* TestClock.withLive(
        pollUntil(detail, (thread) => thread.status === 'Failed'),
      )

      yield* execution.setQuotaResume({
        id,
        runId: paused.runId ?? runId,
        stopSequence: paused.stopSequence ?? 0,
        change: schedule,
      })

      yield* TestClock.setTime(2000)

      yield* TestClock.withLive(
        pollUntil(detail, (thread) => thread.quotaResume?.schedule?.resetsAt === 5000),
      )

      expect(provider.requests).toHaveLength(1)

      yield* TestClock.setTime(5000)

      yield* TestClock.withLive(pollUntil(events, (history) => history.at(-1)?._tag === 'RunEnded'))

      expect(provider.requests).toHaveLength(2)
      expect(provider.requestAt(1).runId).toBe(provider.requestAt(0).runId)
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test.each([
  {
    report: 'a failed probe',
    health: { status: 'Unavailable', checkedAt: 2000, lastSuccessAt: 1000 },
    windows: [available, { ...available, window: 60 }],
  },
  {
    report: 'a partial probe missing the longer window without confirmed removal',
    health: { status: 'Ready', checkedAt: 2000 },
    windows: [{ ...available, window: 60 }],
  },
] as const)(
  'waits for both fresh windows after $report before resuming the bound run once',
  ({ health, windows }) =>
    run(
      Effect.gen(function* () {
        const ready = { status: 'Ready', checkedAt: 62_000, lastSuccessAt: 62_000 } as const
        const reading = { ...available, observedAt: ready.checkedAt }
        const complete = { health: ready, windows: [reading, { ...reading, window: 60 }] }
        const first = yield* Deferred.make<void>()
        let checks = 0

        const { start, seed, request, events, provider, detail } = yield* fixture((force) =>
          Effect.gen(function* () {
            if (!force) {
              return limited
            }

            checks++

            yield* Deferred.succeed(first, undefined)

            const report = checks === 1 ? { health, windows } : complete

            return { accounts: [{ ...work, ...report }] }
          }),
        )

        yield* seed

        const execution = yield* start

        yield* execution.setQuotaResume(request)

        yield* TestClock.setTime(2000)

        yield* Deferred.await(first)

        expect((yield* detail).quotaResume?.schedule?.resetsAt).toBe(2000)
        expect(provider.requests).toHaveLength(0)

        yield* TestClock.adjust('1 minute')

        yield* TestClock.withLive(
          pollUntil(events, (history) => history.at(-1)?._tag === 'RunEnded'),
        )

        expect(checks).toBe(2)
        expect(provider.requests).toHaveLength(1)

        expect(provider.requestAt(0)).toMatchObject({
          runId: 'limited',
          account: { value: 'work' },
        })
      }).pipe(Effect.provide(TestClock.layer())),
    ),
)

const peerRequest = {
  _tag: 'ThreadRequested',
  runId,
  toolCallId: ToolCallId.make('check'),
  request: InputId.make('peer-check'),
  target: ThreadId.make('peer'),
  text: 'Check the contract.',
  notify: true,
} as const

const progress = {
  _tag: 'ThreadRequestProgress',
  request: peerRequest.request,
  targetRun: RunId.make('peer-run'),
  status: 'running',
} as const

test('holds a message through request updates until the scheduled run continues', () =>
  run(
    Effect.gen(function* () {
      const { start, seed, detail, events, request, target, provider, store } = yield* fixture(
        recover,
        scriptedProvider([answer, answer]),
        [peerRequest],
      )

      yield* seed

      const execution = yield* start
      const later = InputId.make('later')

      yield* store.append(target.id, progress)

      expect((yield* detail).quotaResume).toEqual({ account: 'work', runId, stopSequence: 5 })

      yield* execution.setQuotaResume(request)

      yield* execution.submit({
        id: target.id,
        inputId: later,
        text: 'Then check.',
        attachmentIds: [],
      })

      yield* store.appendBatch(target.id, [
        {
          _tag: 'ThreadRequestClosed',
          request: peerRequest.request,
          targetRun: progress.targetRun,
          status: 'completed',
        },
        { _tag: 'ThreadNotificationSkipped', request: peerRequest.request },
        {
          _tag: 'ThreadNoticeQueued',
          notice: NoticeId.make('hold'),
          source: peerRequest.target,
          text: 'Hold.',
        },
      ])

      const held = yield* detail

      expect(held.quotaResume?.schedule?.resetsAt).toBe(2000)

      expect(held.timeline).toContainEqual(
        expect.objectContaining({ _tag: 'ThreadRequest', status: 'completed' }),
      )

      expect(held.timeline.slice(-2)).toMatchObject([
        { inputId: later, queued: true },
        { _tag: 'ThreadNotice', source: peerRequest.target, queued: true },
      ])

      expect(provider.requests).toHaveLength(0)

      yield* TestClock.setTime(2500)

      const history = yield* TestClock.withLive(
        pollUntil(
          events,
          (saved) =>
            saved.some((event) => event._tag === 'InputAccepted' && event.inputId === later) &&
            saved.at(-1)?._tag === 'RunEnded',
        ),
      )

      const accepted = history.flatMap((event) =>
        event._tag === 'InputAccepted' ? [event.runId] : [],
      )

      expect(accepted.slice(1, 2)).toEqual([runId])
      expect(provider.requestAt(0)).toMatchObject({ runId })
      expect((yield* detail).timeline.at(-1)).not.toHaveProperty('queued')
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('late request progress cannot restore a cancelled run or validate its schedule', () =>
  run(
    Effect.gen(function* () {
      const { start, seed, detail, request, target, store } = yield* fixture(recover, undefined, [
        peerRequest,
      ])

      yield* seed

      const execution = yield* start

      yield* execution.setQuotaResume(request)

      const token = (yield* detail).quotaResume?.schedule?.token ?? ''

      expect(token).not.toBe('')

      yield* store.appendBatch(target.id, [{ _tag: 'RunCancelled', runId }, progress])

      expect((yield* detail).quotaResume).toBeUndefined()

      const cancel = execution.setQuotaResume({ ...target, change: { _tag: 'Cancel', token } })

      expect(yield* Effect.result(cancel)).toMatchObject({
        _tag: 'Failure',
        failure: { reason: 'InvalidInput' },
      })
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('keeps the quota pause scheduled until a model switch succeeds after checkout repair', () =>
  run(
    Effect.gen(function* () {
      const { start, seed, detail, events, request, target, provider, fs, cwd } = yield* fixture(
        recover,
        scriptedProvider([answer], withOtherProvider),
      )

      yield* seed

      const execution = yield* start
      const switched = InputId.make('switch')

      yield* execution.setQuotaResume(request)

      const choice = {
        ...target,
        inputId: switched,
        model: 'stub-claude',
        thinking: 'high',
        speed: 'standard',
      }

      expect(
        yield* execution.continueWithModel({ ...choice, model: 'stub' }).pipe(Effect.flip),
      ).toMatchObject({ reason: 'InvalidSettings' })

      const pause = (yield* detail).quotaResume
      const before = yield* events

      expect(pause?.schedule).toMatchObject({ resetsAt: 2000, token: expect.any(String) })

      yield* fs.rename(cwd, cwd + '-moved')

      expect(yield* Effect.flip(execution.continueWithModel(choice))).toMatchObject({
        reason: 'WorkingDirectoryMissing',
      })

      expect((yield* detail).quotaResume).toEqual(pause)
      expect(yield* events).toEqual(before)

      yield* fs.rename(cwd + '-moved', cwd)

      yield* execution.continueWithModel(choice)

      yield* execution.continueWithModel(choice)

      const history = yield* TestClock.withLive(
        pollUntil(events, (saved) => saved.at(-1)?._tag === 'RunEnded'),
      )

      const thread = yield* detail

      expect(provider.requests).toHaveLength(1)
      expect(provider.requestAt(0)).toMatchObject({ model: 'stub-claude' })
      expect(history.filter(({ _tag }) => _tag === 'InputQueued')).toHaveLength(2)
      expect(thread).toMatchObject({ model: 'stub-claude', thinking: 'high' })
      expect(thread.quotaResume).toBeUndefined()

      expect(thread.timeline).toContainEqual(
        expect.objectContaining({ _tag: 'RunContinued', model: 'stub-claude' }),
      )

      yield* TestClock.setTime(2500)

      expect(provider.requests).toHaveLength(1)
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test.each([
  ['an unsupported thinking level', { thinking: 'max' }],
  ['an unsupported speed', { speed: 'fast' }],
  ['a retired model', { model: 'retired' }],
] as const)('resumes on schedule after a model switch is refused for %s', (_case, refused) =>
  run(
    Effect.gen(function* () {
      const { start, seed, detail, events, request, target, provider } = yield* fixture(
        recover,
        scriptedProvider(
          [answer],
          [...withOtherProvider, { ...stubModel, id: 'retired', retired: true }],
        ),
      )

      yield* seed

      const execution = yield* start

      yield* execution.setQuotaResume(request)

      const pause = (yield* detail).quotaResume

      const refusal = yield* Effect.flip(
        execution.continueWithModel({
          ...target,
          inputId: InputId.make('switch'),
          model: 'stub-claude',
          thinking: 'low',
          speed: 'standard',
          ...refused,
        }),
      )

      expect(refusal).toMatchObject({ reason: 'InvalidSettings' })
      expect(pause?.schedule).toMatchObject({ resetsAt: 2000 })
      expect((yield* detail).quotaResume).toEqual(pause)

      yield* TestClock.setTime(2500)

      yield* TestClock.withLive(pollUntil(events, (saved) => saved.at(-1)?._tag === 'RunEnded'))

      expect(provider.requests).toHaveLength(1)
      expect(provider.requestAt(0)).toMatchObject({ runId, model: 'stub' })
    }).pipe(Effect.provide(TestClock.layer())),
  ),
)

test('resumes on schedule after a model switch is refused while the thread is in use', () =>
  run(
    Effect.gen(function* () {
      const { start, authority, seed, detail, events, request, target, provider } = yield* fixture(
        recover,
        scriptedProvider([answer], withOtherProvider),
      )

      yield* seed

      const execution = yield* start

      yield* execution.setQuotaResume(request)

      const pause = (yield* detail).quotaResume

      const refusal = yield* authority.withOwnership(target.id, () =>
        Effect.flip(
          execution.continueWithModel({
            ...target,
            inputId: InputId.make('switch'),
            model: 'stub-claude',
            thinking: 'low',
            speed: 'standard',
          }),
        ),
      )

      expect(refusal).toMatchObject({ reason: 'Busy' })
      expect(pause?.schedule).toMatchObject({ resetsAt: 2000 })
      expect((yield* detail).quotaResume).toEqual(pause)

      yield* TestClock.setTime(2500)

      yield* TestClock.withLive(pollUntil(events, (saved) => saved.at(-1)?._tag === 'RunEnded'))

      expect(provider.requests).toHaveLength(1)
      expect(provider.requestAt(0)).toMatchObject({ runId, model: 'stub' })
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('finishes one model switch when its caller leaves and another switch waits', () =>
  run(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const { start, seed, detail, events, target, provider } = yield* fixture(
        recover,
        scriptedProvider([answer, answer], withOtherProvider),
        undefined,
        undefined,
        {
          connecting: Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
          ),
        },
      )

      yield* seed

      const execution = yield* start

      const choice = { ...target, model: 'stub-claude', thinking: 'high', speed: 'standard' }

      const first = yield* Effect.forkChild(
        execution.continueWithModel({ ...choice, inputId: InputId.make('first') }),
      )

      yield* Deferred.await(entered)

      const second = yield* Effect.forkChild(
        Effect.flip(execution.continueWithModel({ ...choice, inputId: InputId.make('second') })),
        { startImmediately: true },
      )

      yield* Fiber.interrupt(first)

      yield* Deferred.succeed(release, undefined)

      expect(yield* Fiber.join(second)).toMatchObject({ reason: 'InvalidInput' })

      yield* pollUntil(events, (saved) => saved.at(-1)?._tag === 'RunEnded')

      expect(provider.requests).toHaveLength(1)
      expect(yield* detail).toMatchObject({ model: 'stub-claude', thinking: 'high' })
    }),
  ))

const switched = {
  inputId: InputId.make('switch'),
  model: 'stub-claude',
  thinking: 'high',
  speed: 'standard',
} as const

test('refuses a model switch when the timer finishes the paused run first', () =>
  run(
    Effect.gen(function* () {
      let beforeCancel: Effect.Effect<void> = Effect.void

      const { start, seed, detail, events, request, target, provider } = yield* fixture(
        recover,
        scriptedProvider([answer, answer], withOtherProvider),
        undefined,
        undefined,
        {
          intercept: (authority) => ({
            isLive: (id) =>
              Effect.tap(authority.isLive(id), () => Effect.suspend(() => beforeCancel)),
          }),
        },
      )

      yield* seed

      const execution = yield* start

      yield* execution.setQuotaResume(request)

      beforeCancel = TestClock.setTime(2500).pipe(
        Effect.andThen(
          TestClock.withLive(
            pollUntil(
              events,
              (saved) => saved.at(-1)?._tag === 'RunEnded' && !execution.agentBusy(target.id),
            ),
          ),
        ),
        Effect.orDie,
        Effect.asVoid,
      )

      const outcome = yield* Effect.result(execution.continueWithModel({ ...target, ...switched }))

      expect(outcome).toMatchObject({ _tag: 'Failure', failure: { reason: 'InvalidInput' } })
      expect((yield* events).at(-1)).toMatchObject({ _tag: 'RunEnded', runId })
      expect(provider.requests).toHaveLength(1)
      expect(yield* detail).toMatchObject({ model: 'stub' })
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('refuses a model switch while the timer runs the resumed run', () =>
  run(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let beforeCancel: Effect.Effect<void> = Effect.void

      const { start, seed, detail, events, request, target, provider, database } = yield* fixture(
        recover,
        scriptedProvider(
          [
            () =>
              Stream.unwrap(
                Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                  Effect.as(answer()),
                ),
              ),
            answer,
          ],
          withOtherProvider,
        ),
        undefined,
        undefined,
        {
          intercept: (authority) => ({
            isLive: (id) =>
              Effect.tap(authority.isLive(id), () => Effect.suspend(() => beforeCancel)),
          }),
        },
      )

      yield* seed

      const before = yield* events
      using db = new Database(database)
      const execution = yield* start

      yield* execution.setQuotaResume(request)

      beforeCancel = Effect.andThen(TestClock.setTime(2500), Deferred.await(entered))

      const outcome = yield* Effect.result(execution.continueWithModel({ ...target, ...switched }))

      expect(yield* events).toEqual(before)

      expect(db.query('SELECT thread_id FROM thread_quota_resumes').all()).toEqual([
        { thread_id: target.id },
      ])

      expect(outcome).toMatchObject({ _tag: 'Failure', failure: { reason: 'Busy' } })

      yield* Deferred.succeed(release, undefined)

      yield* TestClock.withLive(pollUntil(events, (saved) => saved.at(-1)?._tag === 'RunEnded'))

      expect(provider.requests).toHaveLength(1)
      expect(yield* detail).toMatchObject({ model: 'stub' })
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('refuses a model switch when the resumed run paused again', () =>
  run(
    Effect.gen(function* () {
      let beforeCancel: Effect.Effect<void> = Effect.void
      let resetsAt = 2000

      const { start, seed, detail, events, request, target, provider } = yield* fixture(
        (force) =>
          Effect.sync(() => ({
            accounts: [
              {
                ...work,
                windows: [
                  force
                    ? { ...available, observedAt: resetsAt }
                    : { window: 300, usedPercent: 100, resetsAt, observedAt: 0 },
                ],
              },
            ],
          })),
        scriptedProvider(
          [
            () =>
              Stream.fail(new ProviderError({ reason: 'UsageLimitReached', message: 'Limited.' })),
            answer,
          ],
          withOtherProvider,
        ),
        undefined,
        undefined,
        {
          intercept: (authority) => ({
            isLive: (id) =>
              Effect.tap(authority.isLive(id), () =>
                Effect.suspend(() => {
                  const next = beforeCancel

                  beforeCancel = Effect.void

                  return next
                }),
              ),
          }),
        },
      )

      yield* seed

      const execution = yield* start

      yield* execution.setQuotaResume(request)

      beforeCancel = Effect.gen(function* () {
        yield* TestClock.setTime(2500)

        const paused = yield* TestClock.withLive(
          pollUntil(
            detail,
            ({ quotaResume }) => (quotaResume?.stopSequence ?? 0) > target.stopSequence,
          ),
        )

        resetsAt = 5000

        yield* execution.setQuotaResume({
          ...target,
          stopSequence: paused.quotaResume?.stopSequence ?? 0,
          change: { ...schedule, resetsAt },
        })
      }).pipe(Effect.orDie)

      const outcome = yield* Effect.result(execution.continueWithModel({ ...target, ...switched }))

      expect((yield* detail).quotaResume).toMatchObject({ runId, schedule: { resetsAt: 5000 } })
      expect(outcome).toMatchObject({ _tag: 'Failure', failure: { reason: 'InvalidInput' } })

      yield* TestClock.setTime(5500)

      yield* TestClock.withLive(pollUntil(events, (saved) => saved.at(-1)?._tag === 'RunEnded'))

      expect(provider.requests).toHaveLength(2)
      expect(provider.requestAt(1)).toMatchObject({ runId, model: 'stub' })
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('refuses a model switch when a run without a live owner paused again', () =>
  run(
    Effect.gen(function* () {
      let beforeCancel: Effect.Effect<void> = Effect.void

      const { start, seed, store, events, target } = yield* fixture(
        recover,
        scriptedProvider([answer], withOtherProvider),
        undefined,
        undefined,
        {
          intercept: (authority) => ({
            isLive: (id) =>
              Effect.tap(authority.isLive(id), () => Effect.suspend(() => beforeCancel)),
          }),
        },
      )

      yield* seed

      const execution = yield* start

      beforeCancel = store
        .append(target.id, {
          _tag: 'RunPaused',
          runId,
          reason: 'UsageLimitReached',
          message: 'Newer pause.',
        })
        .pipe(Effect.orDie, Effect.asVoid)

      const outcome = yield* Effect.result(execution.continueWithModel({ ...target, ...switched }))

      expect((yield* events).at(-1)).toMatchObject({ _tag: 'RunPaused', message: 'Newer pause.' })
      expect(outcome).toMatchObject({ _tag: 'Failure', failure: { reason: 'InvalidInput' } })
    }),
  ))

test('keeps the schedule of a newer pause when a model switch cancels the older one', () =>
  run(
    Effect.gen(function* () {
      let afterCancel: Effect.Effect<void> = Effect.void

      const { start, seed, store, detail, events, request, target, provider } = yield* fixture(
        recover,
        scriptedProvider([answer, answer], withOtherProvider),
        undefined,
        undefined,
        {
          intercept: (authority) => ({
            withOwnership: (id, use) =>
              Effect.tap(authority.withOwnership(id, use), () =>
                Effect.suspend(() => {
                  const next = afterCancel

                  afterCancel = Effect.void

                  return next
                }),
              ),
          }),
        },
      )

      yield* seed

      const execution = yield* start

      yield* execution.setQuotaResume(request)

      const newer = RunId.make('newer')
      const later = InputId.make('later')

      afterCancel = Effect.gen(function* () {
        const saved = yield* store.appendBatch(target.id, [
          {
            _tag: 'InputQueued',
            inputId: later,
            text: 'Work again',
            delivery: 'Interrupt',
            attachments: [],
            mentions: [],
          },
          { _tag: 'InputAccepted', inputId: later, runId: newer },
          { _tag: 'ProviderAccountBound', account: work.id, runId: newer },
          { _tag: 'RunPaused', runId: newer, reason: 'UsageLimitReached', message: 'Limited.' },
        ])

        yield* execution.setQuotaResume({
          ...request,
          runId: newer,
          stopSequence: saved.at(-1)?.sequence ?? 0,
        })
      }).pipe(Effect.orDie)

      const outcome = yield* Effect.result(execution.continueWithModel({ ...target, ...switched }))

      expect((yield* detail).quotaResume).toMatchObject({
        runId: newer,
        schedule: { resetsAt: 2000 },
      })

      expect(outcome).toMatchObject({ _tag: 'Failure', failure: { reason: 'InvalidInput' } })

      yield* TestClock.setTime(2500)

      yield* TestClock.withLive(pollUntil(events, (saved) => saved.at(-1)?._tag === 'RunEnded'))

      expect(provider.requests).toHaveLength(1)
      expect(provider.requestAt(0)).toMatchObject({ runId: newer, model: 'stub' })
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('finishes a model switch when the thread is briefly in use after the cancel', () =>
  run(
    Effect.gen(function* () {
      let claims = 0

      const { start, seed, events, target, provider } = yield* fixture(
        recover,
        scriptedProvider([answer], withOtherProvider),
        undefined,
        undefined,
        {
          intercept: (authority) => ({
            withOwnership: (id, use) =>
              Effect.suspend(() => {
                claims++

                const claim = authority.withOwnership(id, use)

                return claims === 2 ? authority.withOwnership(id, () => claim) : claim
              }),
          }),
        },
      )

      yield* seed

      const execution = yield* start

      const outcome = yield* Effect.result(execution.continueWithModel({ ...target, ...switched }))

      expect(outcome).toMatchObject({ _tag: 'Success' })

      yield* pollUntil(events, (saved) => saved.at(-1)?._tag === 'RunEnded')

      expect(provider.requests).toHaveLength(1)
      expect(provider.requestAt(0)).toMatchObject({ model: 'stub-claude' })
    }),
  ))

test('sends held messages when the user cancels the scheduled resume', () =>
  run(
    Effect.gen(function* () {
      const { start, seed, detail, events, request, target, provider } = yield* fixture(recover)

      yield* seed

      const execution = yield* start
      const later = InputId.make('later')

      yield* execution.setQuotaResume(request)

      yield* execution.submit({
        id: target.id,
        inputId: later,
        text: 'Then check.',
        attachmentIds: [],
      })

      const token = (yield* detail).quotaResume?.schedule?.token ?? ''

      yield* execution.setQuotaResume({ ...target, change: { _tag: 'Cancel', token } })

      const history = yield* TestClock.withLive(
        pollUntil(events, (saved) => saved.at(-1)?._tag === 'RunEnded'),
      )

      expect(provider.requests).toHaveLength(1)

      expect(history).toContainEqual(
        expect.objectContaining({ _tag: 'InputAccepted', inputId: later }),
      )
    }).pipe(Effect.provide(TestClock.layer())),
  ))

test('keeps the scheduled resume and its held message when a Board report arrives', () =>
  run(
    Effect.gen(function* () {
      const { start, seed, detail, events, request, target, provider, store } = yield* fixture(
        recover,
        scriptedProvider([answer, answer]),
      )

      yield* seed

      const execution = yield* start

      yield* execution.setQuotaResume(request)

      yield* store.append(target.id, {
        _tag: 'BoardReportDelivered',
        objective: ObjectiveId.make('import'),
        revision: 8,
        deliveryId: 'delivery',
        text: 'The import works.',
      })

      yield* execution.submit({
        id: target.id,
        inputId: InputId.make('later'),
        text: 'Then check.',
        attachmentIds: [],
      })

      const paused = yield* detail

      expect(paused.quotaResume).toMatchObject({ stopSequence: 4, schedule: { resetsAt: 2000 } })
      expect(paused.timeline.at(-1)).toMatchObject({ text: 'Then check.', queued: true })
      expect(provider.requests).toHaveLength(0)

      yield* TestClock.setTime(2500)

      yield* TestClock.withLive(pollUntil(events, (saved) => saved.at(-1)?._tag === 'RunEnded'))

      expect(provider.requestAt(0)).toMatchObject({ runId, account: { value: 'work' } })
    }).pipe(Effect.provide(TestClock.layer())),
  ))
