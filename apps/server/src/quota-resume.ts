import type { ThreadId } from '@harness/contracts/ids'
import type { AccountTarget, ProviderUsage } from '@harness/contracts/provider-account'
import { matchingQuota, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SetQuotaResume } from '@harness/contracts/workspace-rpc'
import { threadRunIsLive } from '@harness/thread-runtime/thread-runtime'
import { Array, Clock, Deferred, Effect, FiberMap, FileSystem, Option, Schedule } from 'effect'

import { makeQuotaResumeStore, quotaPause } from './quota-resume-store.ts'
import type { ResumeJob } from './quota-resume-store.ts'
import { clientInputRejection, savedEvents, storedThread } from './thread-attempt.ts'
import type { ContinuationClaim } from './thread-attempt.ts'
import type { ThreadChanges } from './thread-changes.ts'
import type { MeterSources } from './workspace-meters.ts'
import { unavailable } from './workspace-unavailable.ts'

export type QuotaSources = Pick<MeterSources, 'models'> & {
  readonly usage: (
    force?: boolean,
    target?: AccountTarget,
  ) => Effect.Effect<ProviderUsage, WorkspaceError>
}

type Target = Omit<SetQuotaResume, 'change'>

type Execution = {
  readonly changes: ThreadChanges
  readonly busy: (id: ThreadId) => boolean
  readonly continuation: (
    id: ThreadId,
    claim: ContinuationClaim,
  ) => Effect.Effect<Deferred.Deferred<void, WorkspaceError>>
}

const stale = () => new WorkspaceError({ reason: 'InvalidInput' })
const backoff = Schedule.min([Schedule.exponential('1 minute'), Schedule.spaced('15 minutes')])

const currentPause = Effect.fnUntraced(function* (
  database: string,
  sources: QuotaSources,
  target: Target,
) {
  const thread = yield* storedThread(database, target.id)
  const rejection = clientInputRejection(thread)

  if (rejection) {
    return yield* rejection
  }

  if (Option.isNone(thread)) {
    return yield* new WorkspaceError({ reason: 'NotFound' })
  }

  const { model } = thread.value
  const provider = sources.models.find(({ id }) => id === model)?.provider
  const events = yield* savedEvents(database, target.id).pipe(Effect.mapError(unavailable))
  const pause = quotaPause(events)

  if (
    provider === undefined ||
    pause?.runId !== target.runId ||
    pause.stopSequence !== target.stopSequence
  ) {
    return yield* stale()
  }

  return { id: target.id, ...pause, model, provider }
})

const freshBlockers = (job: ResumeJob, quota: ReturnType<typeof matchingQuota>, now: number) => {
  const { windows, health } = quota

  if (health) {
    const success = health.lastSuccessAt ?? health.checkedAt

    if (
      health.status !== 'Ready' ||
      success < job.resetsAt ||
      health.checkedAt > now ||
      success > health.checkedAt
    ) {
      return undefined
    }
  }

  const sole = job.provider === 'Codex' ? health?.soleWindowMinutes : undefined

  const required = Array.map(job.windows, (window) =>
    sole !== undefined &&
    typeof window === 'number' &&
    window > sole &&
    !windows?.some((reading) => reading.window === window)
      ? sole
      : window,
  )

  const confirmed = required.every((window) =>
    windows?.some((reading) => reading.window === window && reading.observedAt >= job.resetsAt),
  )

  return confirmed ? required : undefined
}

const waitUntil = Effect.fnUntraced(function* (reset: number) {
  while (true) {
    const remaining = reset - (yield* Clock.currentTimeMillis)

    if (remaining <= 0) {
      return
    }

    yield* Effect.sleep(Math.min(remaining, 3_600_000))
  }
})

const setup = Effect.fnUntraced(function* (
  database: string,
  sources: QuotaSources,
  execution: Execution,
) {
  const store = yield* makeQuotaResumeStore(database)
  const fs = yield* FileSystem.FileSystem
  const timers = yield* FiberMap.make<string>()
  const changed = (id: ThreadId) => Effect.sync(() => execution.changes.publish(id, 'Interactive'))

  const live = (id: ThreadId) =>
    threadRunIsLive(database, id).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.mapError(unavailable),
    )

  const validate = (job: ResumeJob) =>
    currentPause(database, sources, job).pipe(
      Effect.filterOrFail(
        (pause) =>
          pause.model === job.model &&
          pause.account === job.account &&
          pause.provider === job.provider,
        stale,
      ),
    )

  const attempt = Effect.fnUntraced(function* (job: ResumeJob) {
    yield* validate(job)

    const usage = yield* sources.usage(true, job)
    const now = yield* Clock.currentTimeMillis
    const quota = matchingQuota(usage, job, now)

    if (quota.health?.status === 'SignedOut') {
      return yield* stale()
    }

    const required = freshBlockers(job, quota, now)

    if (!required) {
      return yield* unavailable()
    }

    if (quota.resetsAt > 0) {
      const windows = Array.dedupe(
        Array.appendAll(
          required,
          quota.exhausted.map(({ window }) => window),
        ),
      )

      const next = { ...job, resetsAt: quota.resetsAt, windows }

      yield* store.postpone(job, next)

      yield* changed(job.id)

      return next
    }

    const acquire = validate(job).pipe(Effect.andThen(store.claim(job)))

    const started = yield* Effect.uninterruptible(
      Effect.suspend(() =>
        execution.busy(job.id)
          ? Effect.fail(new WorkspaceError({ reason: 'Busy' }))
          : execution.continuation(job.id, { runId: job.runId, acquire }),
      ),
    )

    yield* Deferred.await(started)

    yield* store.remove(job)
  })

  const watch = (job: ResumeJob) =>
    FiberMap.run(
      timers,
      job.token,
      Effect.gen(function* () {
        let current: ResumeJob | undefined = job

        while (current !== undefined) {
          const pending: ResumeJob = current

          yield* waitUntil(pending.resetsAt)

          current = yield* attempt(pending).pipe(
            Effect.retry({
              schedule: backoff,
              while: ({ reason }) => reason === 'Busy' || reason === 'Unavailable',
            }),
            Effect.catch(() => store.remove(pending).pipe(Effect.ignore, Effect.as(undefined))),
          )
        }

        yield* changed(job.id)
      }),
    )

  yield* Effect.forEach(store.saved, ({ job }) => watch(job), { discard: true })

  return Effect.fnUntraced(function* (request: SetQuotaResume) {
    const { id, change } = request

    if (change._tag === 'Cancel') {
      yield* store.cancel(request, change.token, live(id))

      yield* changed(id)

      yield* FiberMap.remove(timers, change.token)

      return
    }

    const pause = yield* currentPause(database, sources, request)
    const usage = yield* sources.usage(false, pause)
    const quota = matchingQuota(usage, pause, yield* Clock.currentTimeMillis)
    const windows = quota.exhausted.map(({ window }) => window)

    if (
      quota.resetsAt <= 0 ||
      quota.resetsAt !== change.resetsAt ||
      !Array.isArrayNonEmpty(windows)
    ) {
      return yield* stale()
    }

    if (execution.busy(id) || (yield* live(id))) {
      return yield* new WorkspaceError({ reason: 'Busy' })
    }

    const job = { ...pause, token: crypto.randomUUID(), resetsAt: change.resetsAt, windows }

    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        if (!(yield* store.save(job))) {
          return yield* stale()
        }

        yield* watch(job)

        yield* changed(id)
      }),
    )
  })
})

export const makeQuotaResumes = (
  database: string,
  sources: QuotaSources | undefined,
  execution: Execution,
) =>
  sources === undefined
    ? Effect.succeed(() => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })))
    : setup(database, sources, execution).pipe(
        Effect.catch(() =>
          Effect.as(Effect.logWarning('Could not load scheduled quota resumes.'), () =>
            Effect.fail(unavailable()),
          ),
        ),
      )
