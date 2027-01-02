import { selectModelSettings } from '@harness/agent-loop/model-provider'
import { cancelledRun } from '@harness/agent-loop/run-cancellation'
import type { PausedRun } from '@harness/agent-loop/run-cancellation'
import type { ThreadCoordination } from '@harness/agent-loop/thread-coordination'
import { submittedInput } from '@harness/agent-loop/thread-projections'
import type { ThreadId } from '@harness/contracts/ids'
import type { AccountTarget, ProviderUsage } from '@harness/contracts/provider-account'
import type { TeamLimitPause } from '@harness/contracts/team-limit'
import type { ThreadSettingsError, UpdateThreadSettings } from '@harness/contracts/thread-settings'
import { matchingQuota, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type {
  ContinueWithModel,
  SetQuotaResume,
  SubmitThreadInput,
} from '@harness/contracts/workspace-rpc'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Array, Clock, Deferred, Effect, FiberMap, Option, Schedule } from 'effect'

import { heldPause, quotaPause } from './quota-pause.ts'
import { makeQuotaResumeStore } from './quota-resume-store.ts'
import type { ResumeJob } from './quota-resume-store.ts'
import { clientInputRejection, savedEvents } from './thread-attempt.ts'
import type { ContinuationClaim } from './thread-attempt.ts'
import type { ThreadChanges } from './thread-changes.ts'
import type { ThreadLookup } from './thread-lookup.ts'
import { released } from './thread-stop.ts'
import { makeThreadTurns } from './thread-turns.ts'
import type { MeterSources } from './workspace-meters.ts'
import { invalidSettings, readOnly, unavailable } from './workspace-unavailable.ts'
import type { WorktreeReclaim } from './worktree-reclaim.ts'

export type QuotaSources = Pick<MeterSources, 'models'> & {
  readonly usage: (
    force?: boolean,
    target?: AccountTarget,
  ) => Effect.Effect<ProviderUsage, WorkspaceError>
}

type Target = Omit<SetQuotaResume, 'change'>

type Execution = {
  readonly stored: ThreadLookup
  readonly authority: ThreadAuthority
  readonly recovery: WorktreeReclaim['Service']['recovery'] | undefined
  readonly changes: ThreadChanges
  readonly busy: (id: ThreadId) => boolean
  readonly teamLimit: ThreadCoordination['Service']['teamLimit']
  readonly continuation: (
    id: ThreadId,
    claim: ContinuationClaim,
  ) => Effect.Effect<Deferred.Deferred<void, WorkspaceError>>
  readonly cancel: (id: ThreadId, target: PausedRun) => Effect.Effect<void, WorkspaceError>
  readonly resume: (id: ThreadId) => Effect.Effect<void>
  readonly updateSettings: (
    request: UpdateThreadSettings,
  ) => Effect.Effect<void, WorkspaceError | ThreadSettingsError>
  readonly submit: (
    request: SubmitThreadInput,
    model: string,
  ) => Effect.Effect<unknown, WorkspaceError>
}

const stale = () => new WorkspaceError({ reason: 'InvalidInput' })
const backoff = Schedule.min([Schedule.exponential('1 minute'), Schedule.spaced('15 minutes')])

const currentPause = Effect.fnUntraced(function* (
  database: string,
  stored: ThreadLookup,
  sources: QuotaSources,
  target: Target,
) {
  const thread = yield* stored(target.id)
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
    if (health.status !== 'Ready' || health.checkedAt < job.resetsAt || health.checkedAt > now) {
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

const teamWait = ({ resetsAt, window }: TeamLimitPause) => ({
  resetsAt,
  windows: Array.of(window),
})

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
  const timers = yield* FiberMap.make<string>()
  const inTurn = yield* makeThreadTurns

  const changed = (id: ThreadId) =>
    Effect.sync(() => {
      execution.changes.publish(id, 'Interactive')

      execution.changes.recheckBoard({ owner: id })
    })

  const validate = (job: ResumeJob) =>
    currentPause(database, execution.stored, sources, job).pipe(
      Effect.filterOrFail(
        (pause) =>
          pause.model === job.model &&
          pause.account === job.account &&
          pause.provider === job.provider,
        stale,
      ),
    )

  const quotaWait = Effect.fnUntraced(function* (job: ResumeJob) {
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

    if (quota.resetsAt <= 0) {
      return undefined
    }

    const windows = Array.dedupe(
      Array.appendAll(
        required,
        quota.exhausted.map(({ window }) => window),
      ),
    )

    return { resetsAt: quota.resetsAt, windows }
  })

  const teamLimitWait = Effect.fnUntraced(function* (
    pause: Effect.Success<ReturnType<typeof validate>>,
  ) {
    const limit = execution.teamLimit && (yield* execution.teamLimit.reached(pause.id, pause))

    return limit && teamWait(limit)
  })

  const attempt = Effect.fnUntraced(function* (job: ResumeJob) {
    const pause = yield* validate(job)
    const wait = yield* pause.teamLimit ? teamLimitWait(pause) : quotaWait(job)

    if (wait) {
      const next = { ...job, ...wait }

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

  const holds = (id: ThreadId) =>
    Effect.gen(function* () {
      const job = yield* store.find(id)

      if (job === undefined) {
        return false
      }

      const pause = quotaPause(yield* savedEvents(database, id).pipe(Effect.mapError(unavailable)))

      return (
        pause?.runId === job.runId &&
        pause.stopSequence === job.stopSequence &&
        pause.teamLimit === undefined
      )
    })

  const unschedule = Effect.fnUntraced(function* ({ id, runId, stopSequence }: Target) {
    const job = yield* store.find(id)

    if (job?.runId === runId && job.stopSequence === stopSequence) {
      yield* store.remove(job)

      yield* FiberMap.remove(timers, job.token)
    }
  })

  const ensureCancelled = ({ id, runId }: Target) =>
    savedEvents(database, id).pipe(
      Effect.mapError(unavailable),
      Effect.filterOrFail((events) => Option.isSome(cancelledRun(events, runId)), stale),
    )

  const switchModel = Effect.fnUntraced(function* (request: ContinueWithModel) {
    const { id, runId, stopSequence, inputId, model, thinking, speed } = request
    const events = yield* savedEvents(database, id).pipe(Effect.mapError(unavailable))

    if (submittedInput(events, inputId)) {
      return
    }

    const pause = yield* currentPause(database, execution.stored, sources, {
      id,
      runId,
      stopSequence,
    })

    if (model === pause.model) {
      return yield* invalidSettings()
    }

    yield* selectModelSettings(
      sources.models.filter(({ retired }) => retired !== true),
      { model, thinking, speed },
    ).pipe(Effect.mapError(invalidSettings))

    if (execution.recovery) {
      const thread = yield* execution.stored(id).pipe(
        Effect.flatMap(Effect.fromOption),
        Effect.catchTag('NoSuchElementError', () => Effect.fail(stale())),
      )

      yield* execution.recovery.ensure({ ...thread, id })
    }

    if (execution.busy(id) || (yield* execution.authority.isLive(id))) {
      return yield* new WorkspaceError({ reason: 'Busy' })
    }

    yield* execution.cancel(id, {
      runId,
      paused: (saved) => {
        const current = quotaPause(saved)

        return current?.runId === runId && current.stopSequence === stopSequence
      },
    })

    yield* unschedule(request)

    yield* ensureCancelled(request).pipe(
      Effect.andThen(execution.updateSettings({ id, model, thinking, speed, account: null })),
      Effect.retry({ ...released, while: ({ reason }) => reason === 'Busy' }),
      Effect.catchTag('ThreadSettingsError', () => Effect.fail(invalidSettings())),
    )

    yield* execution.submit({ id, inputId, text: '', continuation: true }, model)

    yield* changed(id)
  })

  const continueWith = (request: ContinueWithModel) => inTurn(request.id, switchModel(request))

  const resumeBelowLimit = Effect.fnUntraced(function* (id: ThreadId) {
    const found = quotaPause(yield* savedEvents(database, id).pipe(Effect.mapError(unavailable)))

    if (!found?.teamLimit) {
      return
    }

    const pause = yield* currentPause(database, execution.stored, sources, { id, ...found })

    if (yield* teamLimitWait(pause)) {
      return
    }

    const held = yield* store.find(id)
    const scheduled = held?.stopSequence === pause.stopSequence ? held : undefined

    const job = {
      ...pause,
      ...teamWait(found.teamLimit),
      token: scheduled?.token ?? crypto.randomUUID(),
      resetsAt: yield* Clock.currentTimeMillis,
    }

    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        yield* scheduled ? store.postpone(scheduled, job) : store.save(job)

        yield* watch(job)

        yield* changed(id)
      }),
    )
  })

  const quotaReset = Effect.fnUntraced(function* (
    pause: Effect.Success<ReturnType<typeof currentPause>>,
  ) {
    if (pause.teamLimit) {
      return teamWait(pause.teamLimit)
    }

    const usage = yield* sources.usage(false, pause)
    const quota = matchingQuota(usage, pause, yield* Clock.currentTimeMillis)

    return { resetsAt: quota.resetsAt, windows: quota.exhausted.map(({ window }) => window) }
  })

  const set = Effect.fnUntraced(function* (request: SetQuotaResume) {
    const { id, change } = request

    if (change._tag === 'Cancel') {
      yield* store.cancel(request, change.token, execution.authority.isLive(id))

      yield* FiberMap.remove(timers, change.token)

      const events = yield* savedEvents(database, id).pipe(Effect.mapError(unavailable))

      if ((heldPause(events)?.held.length ?? 0) > 0) {
        yield* execution.resume(id)
      }

      yield* changed(id)

      return
    }

    const pause = yield* currentPause(database, execution.stored, sources, request)
    const { resetsAt, windows } = yield* quotaReset(pause)

    if (resetsAt <= 0 || resetsAt !== change.resetsAt || !Array.isArrayNonEmpty(windows)) {
      return yield* stale()
    }

    if (execution.busy(id) || (yield* execution.authority.isLive(id))) {
      return yield* new WorkspaceError({ reason: 'Busy' })
    }

    const job = { ...pause, token: crypto.randomUUID(), resetsAt, windows }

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

  return { set, holds, continueWith, resumeBelowLimit }
})

export const makeQuotaResumes = (
  database: string,
  sources: QuotaSources | undefined,
  execution: Execution,
) =>
  sources === undefined
    ? Effect.succeed({
        set: readOnly,
        holds: () => Effect.succeed(false),
        continueWith: readOnly,
        resumeBelowLimit: readOnly,
      })
    : setup(database, sources, execution).pipe(
        Effect.catch(() =>
          Effect.as(Effect.logWarning('Could not load scheduled quota resumes.'), {
            set: () => Effect.fail(unavailable()),
            holds: () => Effect.succeed(false),
            continueWith: () => Effect.fail(unavailable()),
            resumeBelowLimit: () => Effect.fail(unavailable()),
          }),
        ),
      )
