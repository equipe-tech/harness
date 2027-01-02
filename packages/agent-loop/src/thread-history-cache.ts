import type { InputId, ThreadId } from '@harness/contracts/ids'
import { Clock, Effect, Option, RcMap, Schema, Semaphore } from 'effect'
import type { SqlClient } from 'effect/sql'

import { completeEvents } from './complete-history.ts'
import { appendHistory, followHistory } from './history-lineage.ts'
import { continues, joinTails, reuseHeld, tailCursor, watchedDetail } from './history-prefix.ts'
import { lastSequence } from './history-retention.ts'
import { historyRevisionCoverage, missingHistoryRevisions } from './history-revisions.ts'
import { makeHistoryViews } from './history-views.ts'
import { heldReceipt, receiptLookup } from './input-receipt.ts'
import type { ReceiptLookup } from './input-receipt.ts'
import { makeReaderAdmission, ReaderPriority, ThreadReadPolicy } from './reader-admission.ts'
import type { ResidentHistory } from './resident-history.ts'
import { makeRunCheckpoints, selectColdHistory } from './run-checkpoint.ts'
import { needsFullHistory, reduceRunHistory } from './run-history.ts'
import type { RunRead } from './run-history.ts'
import { readActiveHistory, readSavedHistory } from './saved-thread-history.ts'
import type { SavedRow } from './saved-thread-history.ts'
import { readEventSources } from './saved-thread-log.ts'
import { isReaderAdmissionFailure } from './thread-store-error.ts'

export const retainedCharacters = 64 * 1024 * 1024

const HistoryVersion = Schema.Struct({ revision: Schema.Natural, schema: Schema.Int })
const decodeVersion = Schema.decodeUnknownEffect(HistoryVersion)

type HistoryVersion = typeof HistoryVersion.Type

type DetailRead = 'Resident' | 'Once' | 'Watched'

export const makeThreadHistoryCache = (
  sql: SqlClient.SqlClient,
  capacity = retainedCharacters,
  resident?: ResidentHistory,
) =>
  Effect.flatMap(RcMap.make({ lookup: (_id: ThreadId) => Semaphore.make(1) }), (loads) =>
    historyReader(sql, capacity, loads, resident),
  )

const historyReader = (
  sql: SqlClient.SqlClient,
  capacity: number,
  loads: RcMap.RcMap<ThreadId, Semaphore.Semaphore>,
  resident: ResidentHistory | undefined,
) => {
  const saved = readSavedHistory(sql)
  const admit = makeReaderAdmission(2)
  const admitDetail = makeReaderAdmission(2)

  const fullRead = <A, E>(request: Effect.Effect<A, E>) =>
    Effect.scoped(Effect.andThen(admit, request))

  const histories = resident?.histories ?? makeHistoryViews(capacity)
  const { remember, rememberComplete } = histories
  const guarded: ResidentHistory['load'] = resident?.load ?? ((_, request) => request(() => true))
  const checkpoints = makeRunCheckpoints(sql, histories.textAllowance)
  let trustedSchema: number | undefined

  const discard = () => {
    histories.clear()

    trustedSchema = undefined

    return undefined
  }

  const select = Effect.fnUntraced(function* (threadId: ThreadId, after: number, retain = true) {
    const rows = yield* sql<SavedRow>`
      SELECT sequence, recorded_at AS recordedAt,
        CASE WHEN sequence > ${after} THEN payload END AS payload,
        CASE WHEN sequence > ${after} THEN output_zstd END AS output_zstd,
        COALESCE(
          (SELECT revision FROM thread_history_revisions WHERE thread_id = ${threadId}), 0
        ) AS revision,
        (SELECT schema_version FROM pragma_schema_version) AS schema
      FROM thread_events WHERE thread_id = ${threadId} AND sequence >= ${after}
      ORDER BY sequence
    `

    return yield* decodeRows(rows, after, retain)
  })

  const decodeRows = Effect.fnUntraced(function* (
    rows: ReadonlyArray<SavedRow>,
    after: number,
    retain = true,
  ) {
    const [head] = rows

    return {
      version: head === undefined ? undefined : yield* decodeVersion(head),
      ...(yield* readActiveHistory(rows, after, retain ? histories.textAllowance(rows) : Infinity)),
    }
  })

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

  const reload = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: RunRead | undefined,
    valid: () => boolean,
    observed?: number,
  ) {
    yield* ensureCoverage(observed)

    const saved = yield* reloadRows(threadId, run, trustedSchema)
    const usedAt = yield* Clock.currentTimeMillis

    if (!valid()) {
      return 'archive' in saved ? saved.events : snapshotView(saved, run)
    }

    if ('archive' in saved) {
      return remember(threadId, { ...saved, usedAt }, run, true)
    }

    const { version, ...history } = saved

    if (version && version.schema === trustedSchema) {
      return rememberComplete(threadId, { ...version, ...history, usedAt }, run)
    }

    if (version) {
      trustedSchema = undefined
    }

    histories.forget(threadId)

    followHistory(undefined, history.events)

    return history.events
  })

  const read = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: RunRead | undefined,
    valid: () => boolean,
  ) {
    const held = histories.get(threadId)

    if (!held || (!held.prefix && needsFullHistory(held.archive, run))) {
      return yield* fullRead(reload(threadId, run, valid))
    }

    const { after, watched } = tailCursor(held, lastSequence(held), histories.detail(threadId))
    const fresh = yield* select(threadId, after)
    const tail = joinTails(watched, fresh)

    const usedAt = yield* Clock.currentTimeMillis

    const events = continues(held, fresh.version)
      ? histories.extend(threadId, held, tail, usedAt, run, valid())
      : undefined

    return events ?? (yield* fullRead(reload(threadId, run, valid, fresh.version?.schema)))
  })

  const snapshotView = (snapshot: Effect.Success<ReturnType<typeof select>>, run?: RunRead) => {
    followHistory(undefined, snapshot.events)

    if (!run) {
      return snapshot.events
    }

    const reduced = reduceRunHistory(snapshot)

    return needsFullHistory(reduced.archive, run) ? snapshot.events : reduced.events
  }

  const load = Effect.fnUntraced(function* (threadId: ThreadId, run?: RunRead) {
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
      return yield* select(threadId, 0, false).pipe(
        Effect.map((snapshot) => snapshotView(snapshot, run)),
        Effect.catchIf(missingHistoryRevisions, () => saved(threadId)),
      )
    }

    const now = yield* Clock.currentTimeMillis

    if (needsFullHistory(histories.get(threadId)?.archive, run) || !run) {
      histories.readers.read(threadId, now)
    }

    histories.expire(now)

    const held = resident?.peek(threadId)

    if (held && (held.prefix || !needsFullHistory(held.archive, run))) {
      return remember(threadId, { ...held, usedAt: now }, run, false)
    }

    return yield* readThrough(threadId, run)
  })

  const readThrough = Effect.fnUntraced(function* (threadId: ThreadId, run?: RunRead) {
    const request = guarded(threadId, (valid) => read(threadId, run, valid)).pipe(
      Effect.catchIf(missingHistoryRevisions, () => {
        discard()

        return fullRead(saved(threadId))
      }),
    )

    if (
      !run ||
      histories.get(threadId) ||
      (yield* ReaderPriority) !== 'Thread' ||
      (yield* ThreadReadPolicy)() === 'Command'
    ) {
      return yield* request
    }

    return yield* RcMap.get(loads, threadId).pipe(
      Effect.flatMap((permit) => permit.withPermit(request)),
      Effect.scoped,
    )
  })

  const canLoadDetail = (id: ThreadId, kind: DetailRead) =>
    kind === 'Watched' || (kind === 'Once' && histories.peek(id))

  const reloadDetail = Effect.fnUntraced(function* (
    threadId: ThreadId,
    kind: DetailRead,
    valid: () => boolean,
    observed?: number,
  ) {
    if (!canLoadDetail(threadId, kind)) {
      return
    }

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

    const usedAt = yield* Clock.currentTimeMillis

    if (!version || !valid()) {
      return events
    }

    if (version.schema !== trustedSchema) {
      trustedSchema = undefined

      return events
    }

    const attached = histories.attachDetail(threadId, { ...version, events, sizes, usedAt })

    if (kind === 'Watched' && !attached) {
      histories.retainDetail(threadId, { ...version, events, characters, usedAt })
    }

    return attached ?? events
  })

  const queryDetail = Effect.fnUntraced(function* (
    threadId: ThreadId,
    kind: DetailRead,
    now: number,
    valid: () => boolean,
  ) {
    const watched = kind === 'Watched'

    const base = histories.detailBase(threadId, watched)

    if (!base) {
      return yield* reloadDetail(threadId, kind, valid)
    }

    const tail = yield* select(threadId, lastSequence(base), watched)

    if (!continues(base, tail.version)) {
      if (!watched) {
        return
      }

      if (valid()) {
        histories.releaseDetail(threadId)
      }

      return yield* reloadDetail(threadId, kind, valid, tail.version?.schema)
    }

    const events = appendHistory(
      base.events,
      reuseHeld(histories.peek(threadId), tail.version, tail.events),
    )

    if (watched && valid()) {
      histories.retainDetail(
        threadId,
        watchedDetail(histories.detail(threadId), histories.get(threadId), base, events, tail, now),
      )
    }

    return events
  })

  const peek = Effect.fnUntraced(function* (threadId: ThreadId, kind: DetailRead) {
    const now = yield* Clock.currentTimeMillis

    if (kind !== 'Resident') {
      histories.readers.read(threadId, now)
    }

    histories.expire(now)

    if (resident && Option.isNone(yield* Effect.serviceOption(sql.transactionService))) {
      const held = resident.peek(threadId)

      if (held && (!held.archive || held.prefix)) {
        return completeEvents(held)
      }
    }

    return yield* guarded(threadId, (valid) => queryDetail(threadId, kind, now, valid))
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
      watch: (id: ThreadId) => Effect.asVoid(RcMap.get(watching, id)),
      detail: (id: ThreadId) =>
        detail(id).pipe(Effect.catchIf(missingHistoryRevisions, () => Effect.sync(discard))),
      startCheckpointWriter: (writer: SqlClient.SqlClient) =>
        checkpoints.startWriter(writer, histories.peek),
      checkpoint: (writer: SqlClient.SqlClient, id: ThreadId) =>
        checkpoints.write(writer, id, histories.peek(id)),
      read: (threadId: ThreadId) => load(threadId),
      receiptProbe: Effect.fnUntraced(function* (lookup: ReceiptLookup) {
        histories.expire(yield* Clock.currentTimeMillis)

        const held = resident?.coverage()?.verified && resident.peek(lookup.threadId)

        if (
          held &&
          !held.archive &&
          Option.isNone(yield* Effect.serviceOption(sql.transactionService))
        ) {
          return { receipt: heldReceipt(held.events, lookup.inputId) }
        }

        return { probe: receiptLookup(sql, lookup, histories.peek(lookup.threadId)) }
      }),
      readForSequence: Effect.fnUntraced(function* (threadId: ThreadId, sequence: number) {
        histories.expire(yield* Clock.currentTimeMillis)

        return yield* readEventSources(sql, threadId, sequence, histories.peek(threadId)).pipe(
          Effect.catchIf(missingHistoryRevisions, () => Effect.sync(discard)),
        )
      }),
      readForFollow: (threadId: ThreadId, after: number) => load(threadId, { after }),
      readForRun: (threadId: ThreadId, inputId?: InputId) => load(threadId, { inputId }),
      peek: (threadId: ThreadId) =>
        peek(threadId, 'Resident').pipe(
          Effect.catchIf(missingHistoryRevisions, () => Effect.sync(discard)),
        ),
    }
  })
}
