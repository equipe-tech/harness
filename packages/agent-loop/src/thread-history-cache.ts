import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Clock, Effect, Option, RcMap, Semaphore } from 'effect'
import type { SqlClient } from 'effect/sql'

import { prependCommitted } from './committed-history-tail.ts'
import { completeEvents } from './complete-history.ts'
import { appendHistory, followHistory } from './history-lineage.ts'
import {
  continues,
  extendHistory,
  projectHistory,
  reuseHeld,
  publishConfirmed,
} from './history-prefix.ts'
import {
  lastSequence,
  makeHistoryRetention,
  omitPrefix,
  restoreHistory,
} from './history-retention.ts'
import type { CachedHistory } from './history-retention.ts'
import { historyRevisionCoverage, missingHistoryRevisions } from './history-revisions.ts'
import { historyRows } from './history-rows.ts'
import { makeReaderAdmission, ReaderPriority, ThreadReadPolicy } from './reader-admission.ts'
import { makeRunCheckpoints, selectColdHistory } from './run-checkpoint.ts'
import { needsFullHistory, reopensArchive } from './run-history.ts'
import type { RunRead } from './run-history.ts'
import { readSavedHistory } from './saved-thread-history.ts'
import { readEventSources } from './saved-thread-log.ts'
import { isReaderAdmissionFailure } from './thread-store-error.ts'

export const retainedCharacters = 64 * 1024 * 1024

type DetailRead = 'Resident' | 'Once' | 'Watched'

export const makeThreadHistoryCache = (sql: SqlClient.SqlClient, capacity = retainedCharacters) =>
  Effect.flatMap(RcMap.make({ lookup: (_id: ThreadId) => Semaphore.make(1) }), (loads) =>
    historyReader(sql, capacity, loads),
  )

const historyReader = (
  sql: SqlClient.SqlClient,
  capacity: number,
  loads: RcMap.RcMap<ThreadId, Semaphore.Semaphore>,
) => {
  const saved = readSavedHistory(sql)
  const admit = makeReaderAdmission(2)
  const admitDetail = makeReaderAdmission(2)

  const fullRead = <A, E>(request: Effect.Effect<A, E>) =>
    Effect.flatMap(Effect.serviceOption(sql.transactionService), (transaction) =>
      Option.isSome(transaction) ? request : Effect.scoped(Effect.andThen(admit, request)),
    )

  const histories = makeHistoryRetention(capacity)
  const checkpoints = makeRunCheckpoints(sql, histories.textAllowance)
  let trustedSchema: number | undefined

  const discard = () => {
    histories.clear()

    trustedSchema = undefined

    return undefined
  }

  const { select, decodeRows } = historyRows(sql, histories.textAllowance)

  const remember = (
    threadId: ThreadId,
    entry: CachedHistory,
    run: RunRead | undefined,
    checkCut: boolean,
  ) => {
    histories.forget(threadId)

    const projected = checkCut ? projectHistory(entry, histories.fits(entry)) : entry
    const full = needsFullHistory(projected.archive, run)

    if (full) {
      histories.readers.read(threadId, entry.usedAt)
    }

    const next =
      histories.readers.has(threadId) && histories.fits(projected)
        ? projected
        : omitPrefix(projected)

    const events = full ? completeEvents(next.prefix ? next : entry) : next.events

    histories.retain(
      threadId,
      full && next.prefix ? { ...next, prefix: { ...next.prefix, events } } : next,
    )

    return events
  }

  const rememberComplete = (threadId: ThreadId, entry: CachedHistory, run: RunRead | undefined) => {
    const held = histories.get(threadId)

    if (
      held &&
      !held.prefix &&
      needsFullHistory(held.archive, run) &&
      continues(held, entry) &&
      lastSequence(held) === lastSequence(entry)
    ) {
      return histories.retainPrefix(threadId, held, entry)
    }

    followHistory(undefined, entry.events)

    return remember(threadId, entry, run, true)
  }

  const checkSchema = historyRevisionCoverage(sql).pipe(
    Effect.map((coverage) => (coverage.ready ? coverage.schema : undefined)),
    Effect.catchIf(isReaderAdmissionFailure, () => Effect.succeed(undefined)),
  )

  const ensureCoverage = Effect.fnUntraced(function* (observed?: number) {
    if (trustedSchema === undefined || (observed !== undefined && observed !== trustedSchema)) {
      trustedSchema = yield* checkSchema
    }
  })

  const reloadRows = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: RunRead | undefined,
    schema: number | undefined,
  ) {
    if (!run || schema === undefined || histories.get(threadId)) {
      return yield* select(threadId, 0)
    }

    const rows = yield* selectColdHistory(sql, threadId)
    const [head] = rows

    if (head?.sequence !== 0) {
      return yield* decodeRows(rows, 0)
    }

    const restored = yield* checkpoints.read(threadId, schema, run, head)

    return restored ?? (yield* select(threadId, 0))
  })

  const snapshot = (
    events: ReadonlyArray<ThreadEvent>,
    base?: Pick<CachedHistory, 'revision' | 'schema' | 'archive'>,
  ) => ({
    events,
    revision: base?.revision ?? 0,
    schema: base?.schema ?? trustedSchema,
    trusted: trustedSchema !== undefined && (base === undefined || base.schema === trustedSchema),
    archive: base?.archive,
  })

  const reload = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: RunRead | undefined,
    observed?: number,
  ) {
    yield* ensureCoverage(observed)

    const saved = yield* reloadRows(threadId, run, trustedSchema)

    if ('archive' in saved) {
      const usedAt = yield* Clock.currentTimeMillis

      const events = remember(threadId, { ...saved, usedAt }, run, true)

      return snapshot(events, histories.peek(threadId) ?? saved)
    }

    const { version, ...history } = saved

    if (version && version.schema === trustedSchema) {
      const usedAt = yield* Clock.currentTimeMillis

      const events = rememberComplete(threadId, { ...version, ...history, usedAt }, run)

      return snapshot(events, histories.peek(threadId) ?? version)
    }

    if (version) {
      trustedSchema = undefined
    }

    histories.forget(threadId)

    followHistory(undefined, history.events)

    return snapshot(history.events, version)
  })

  const withPrefix = (threadId: ThreadId, held: NonNullable<ReturnType<typeof histories.get>>) => {
    const latest = histories.peek(threadId)

    return latest?.prefix && 'events' in held && latest.events === held.events ? latest : held
  }

  const readTail = Effect.fnUntraced(function* (
    threadId: ThreadId,
    held: NonNullable<ReturnType<typeof histories.get>>,
    run: RunRead | undefined,
  ) {
    const local =
      run && 'inputId' in run && 'events' in held
        ? histories.committed.take(threadId, held)
        : undefined

    const cursor = local?.events.at(-1)?.sequence ?? lastSequence(held)
    const tail = yield* select(threadId, cursor)

    if (!local || !continues(held, tail.version)) {
      return tail
    }

    return { ...prependCommitted(local, tail), version: tail.version }
  })

  const retainedVersion = (id: ThreadId, current: CachedHistory) => histories.peek(id) ?? current

  const read = Effect.fnUntraced(function* (threadId: ThreadId, run?: RunRead) {
    const held = histories.get(threadId)

    if (!held || (!held.prefix && needsFullHistory(held.archive, run))) {
      return yield* fullRead(reload(threadId, run))
    }

    const tail = yield* readTail(threadId, held, run)

    const cached =
      continues(held, tail.version) && !reopensArchive(held.archive, tail.events)
        ? restoreHistory(withPrefix(threadId, held))
        : undefined

    if (!cached) {
      return yield* fullRead(reload(threadId, run, tail.version?.schema))
    }

    const usedAt = yield* Clock.currentTimeMillis
    const current = { ...extendHistory(cached, tail, histories.detail(threadId)), usedAt }

    const checkCut = tail.events.some((event) => event._tag === 'HistoryCompacted')

    const events =
      !checkCut && histories.extendPacked(threadId, held, current)
        ? current.events
        : remember(threadId, current, run, checkCut)

    return snapshot(events, retainedVersion(threadId, current))
  })

  const load = Effect.fnUntraced(function* (threadId: ThreadId, run?: RunRead) {
    const now = yield* Clock.currentTimeMillis

    if (needsFullHistory(histories.get(threadId)?.archive, run) || !run) {
      histories.readers.read(threadId, now)
    }

    histories.expire(now)

    const request = read(threadId, run).pipe(
      Effect.catchIf(missingHistoryRevisions, () => {
        discard()

        return Effect.map(fullRead(saved(threadId)), (events) => snapshot(events))
      }),
    )

    if (
      !run ||
      histories.get(threadId) ||
      (yield* ReaderPriority) !== 'Thread' ||
      (yield* ThreadReadPolicy)() === 'Command' ||
      Option.isSome(yield* Effect.serviceOption(sql.transactionService))
    ) {
      return yield* request
    }

    return yield* RcMap.get(loads, threadId).pipe(
      Effect.flatMap((permit) => permit.withPermit(request)),
      Effect.scoped,
    )
  })

  const attachDetail = (
    threadId: ThreadId,
    complete: Pick<CachedHistory, 'revision' | 'schema' | 'events' | 'sizes' | 'usedAt'>,
  ) => {
    const active = histories.peek(threadId)

    return active?.archive &&
      !active.prefix &&
      continues(active, complete) &&
      lastSequence(active) <= lastSequence(complete)
      ? histories.attachPrefix(threadId, complete)
      : undefined
  }

  const reloadDetail = Effect.fnUntraced(function* (
    threadId: ThreadId,
    kind: DetailRead,
    observed?: number,
  ) {
    yield* ensureCoverage(observed)

    if (trustedSchema === undefined) {
      return
    }

    const loaded = yield* admitDetail.pipe(
      Effect.matchEffect({
        onFailure: (error) =>
          isReaderAdmissionFailure(error) ? Effect.succeed(undefined) : Effect.fail(error),
        onSuccess: () => select(threadId, 0),
      }),
      Effect.scoped,
    )

    if (!loaded) {
      return
    }

    const { version, events, sizes, characters } = loaded

    if (!version) {
      return events
    }

    if (version.schema !== trustedSchema) {
      trustedSchema = undefined

      return events
    }

    const usedAt = yield* Clock.currentTimeMillis
    const attached = attachDetail(threadId, { ...version, events, sizes, usedAt })

    if (kind === 'Watched' && !attached) {
      histories.retainDetail(threadId, { ...version, events, characters, usedAt })
    }

    return attached ?? events
  })

  const detailBase = (threadId: ThreadId, watched: boolean) => {
    const cached = histories.peek(threadId) ?? histories.peekReserve(threadId)
    const detail = watched ? histories.detail(threadId) : undefined

    if (
      !cached ||
      (cached.archive && !cached.prefix) ||
      (detail && lastSequence(cached) < lastSequence(detail))
    ) {
      return detail
    }

    return {
      revision: cached.revision,
      schema: cached.schema,
      events: completeEvents(cached),
      characters: cached.characters + (cached.prefix?.characters ?? 0),
    }
  }

  const extendDetail = (
    threadId: ThreadId,
    base: NonNullable<ReturnType<typeof detailBase>>,
    latest: Pick<CachedHistory, 'events' | 'characters'>,
    usedAt: number,
  ) => {
    if (base === histories.detail(threadId) || latest.events !== base.events) {
      const { revision, schema } = base

      histories.retainDetail(threadId, { revision, schema, ...latest, usedAt })
    }
  }

  const peek = Effect.fnUntraced(function* (threadId: ThreadId, kind: DetailRead) {
    const now = yield* Clock.currentTimeMillis
    const watched = kind === 'Watched'

    if (kind !== 'Resident') {
      histories.readers.read(threadId, now)
    }

    histories.expire(now)

    const base = detailBase(threadId, watched)

    if (!base) {
      return watched || (kind === 'Once' && histories.peek(threadId))
        ? yield* reloadDetail(threadId, kind)
        : undefined
    }

    const tail = yield* select(threadId, lastSequence(base), watched)

    if (!continues(base, tail.version)) {
      if (!watched) {
        return
      }

      histories.releaseDetail(threadId)

      return yield* reloadDetail(threadId, kind, tail.version?.schema)
    }

    const events = appendHistory(
      base.events,
      reuseHeld(histories.peek(threadId), tail.version, tail.events),
    )

    if (watched) {
      extendDetail(threadId, base, { events, characters: base.characters + tail.characters }, now)
    }

    return events
  })

  const watchers = RcMap.make({
    lookup: (id: ThreadId) =>
      Effect.acquireRelease(
        Effect.tap(Semaphore.make(1), () => Effect.sync(() => histories.readers.watch(id))),
        () =>
          Effect.sync(() => {
            histories.readers.unwatch(id)

            histories.releaseDetail(id)
          }),
      ),
  })

  return Effect.map(watchers, (watching) => {
    const detail = Effect.fnUntraced(function* (id: ThreadId) {
      if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
        return yield* peek(id, 'Resident')
      }

      return yield* RcMap.getOption(watching, id).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => peek(id, 'Once'),
            onSome: (permit) => permit.withPermit(peek(id, 'Watched')),
          }),
        ),
        Effect.scoped,
      )
    })

    return {
      record: histories.committed.record,
      runCursor: (threadId: ThreadId, inputId?: InputId) => {
        const held = histories.get(threadId)

        if (!held || (!held.prefix && needsFullHistory(held.archive, { inputId }))) {
          return undefined
        }

        const local = 'events' in held ? histories.committed.cursor(threadId, held) : undefined

        return local ?? lastSequence(held)
      },
      watch: (id: ThreadId) => Effect.asVoid(RcMap.get(watching, id)),
      detail: (id: ThreadId) =>
        detail(id).pipe(Effect.catchIf(missingHistoryRevisions, () => Effect.sync(discard))),
      startCheckpointWriter: (writer: SqlClient.SqlClient) =>
        checkpoints.startWriter(writer, histories.peek),
      checkpoint: (writer: SqlClient.SqlClient, id: ThreadId) =>
        checkpoints.write(writer, id, histories.peek(id)),
      publish: publishConfirmed(histories, remember),
      validate: (threadId: ThreadId, inputId?: InputId) => load(threadId, { inputId }),
      read: (threadId: ThreadId) => Effect.map(load(threadId), (state) => state.events),
      readForSequence: Effect.fnUntraced(function* (threadId: ThreadId, sequence: number) {
        histories.expire(yield* Clock.currentTimeMillis)

        return yield* readEventSources(sql, threadId, sequence, histories.peek(threadId)).pipe(
          Effect.catchIf(missingHistoryRevisions, () => Effect.sync(discard)),
        )
      }),
      readForFollow: (threadId: ThreadId, after: number) =>
        Effect.map(load(threadId, { after }), (state) => state.events),
      readForRun: (threadId: ThreadId, inputId?: InputId) =>
        Effect.map(load(threadId, { inputId }), (state) => state.events),
      peek: (threadId: ThreadId) =>
        peek(threadId, 'Resident').pipe(
          Effect.catchIf(missingHistoryRevisions, () => Effect.sync(discard)),
        ),
    }
  })
}
