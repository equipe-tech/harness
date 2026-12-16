import {
  commandProcessSpan,
  historyWriteSpan,
  recoveryTraceFile,
  rotatedTraceFile,
  TraceLine,
  workspaceRecoverySpan,
} from '@harness/contracts/server-trace'
import type { SpanAttribute, SpanRecord, TraceRecord } from '@harness/contracts/server-trace'
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  Queue,
  Schema,
  Tracer,
} from 'effect'

import { appendPrivateFile } from './private-file.ts'

const rotationBytes = 20 * 1024 * 1024
const recoveryRotationBytes = 1024 * 1024
const shortSpanMs = 10

const encodeLine = Schema.encodeSync(TraceLine)

const decodeLine = Schema.decodeUnknownOption(TraceLine)

export const TraceRetention = Context.Reference<{
  readonly forgetThreads: (threads: ReadonlyArray<string>) => Effect.Effect<void>
}>('@harness/server/TraceRetention', { defaultValue: () => ({ forgetThreads: () => Effect.void }) })

type ForgetThreads = {
  readonly _tag: 'ForgetThreads'
  readonly threads: ReadonlyArray<string>
  readonly done: Deferred.Deferred<void>
}

type TraceEntry = TraceRecord | ForgetThreads

const millis = (nanos: bigint) => Math.round(Number(nanos) / 1000) / 1000

const spanStatus = (exit: Exit.Exit<unknown, unknown>): SpanRecord['status'] => {
  if (Exit.isSuccess(exit)) {
    return 'Ok'
  }

  return Cause.hasInterruptsOnly(exit.cause) ? 'Interrupted' : 'Failed'
}

const isAttribute = (entry: [string, unknown]): entry is [string, SpanAttribute] =>
  typeof entry[1] === 'string' || typeof entry[1] === 'number' || typeof entry[1] === 'boolean'

class RecordedSpan extends Tracer.NativeSpan {
  readonly #ended: (span: RecordedSpan) => void

  constructor(
    options: ConstructorParameters<typeof Tracer.NativeSpan>[0],
    ended: (span: RecordedSpan) => void,
  ) {
    super(options)

    this.#ended = ended
  }

  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    if (this.status._tag === 'Started') {
      super.end(endTime, exit)

      this.#ended(this)
    }
  }
}

const spanRecord = (span: RecordedSpan): Option.Option<SpanRecord> => {
  if (span.status._tag !== 'Ended') {
    return Option.none()
  }

  const { endTime, exit } = span.status
  const durationMs = millis(endTime - span.startTime)
  const status = spanStatus(exit)

  if (
    status === 'Ok' &&
    durationMs < shortSpanMs &&
    span.events.length === 0 &&
    span.name !== commandProcessSpan &&
    span.name !== historyWriteSpan &&
    span.name !== workspaceRecoverySpan
  ) {
    return Option.none()
  }

  const parent = Option.getOrUndefined(span.parent)

  return Option.some({
    _tag: 'Span',
    name: span.name,
    traceId: span.traceId,
    spanId: span.spanId,
    ...(parent && { parentSpanId: parent.spanId }),
    startedAt: Math.round(millis(span.startTime)),
    durationMs,
    status,
    attributes: Object.fromEntries(Array.from(span.attributes).filter(isAttribute)),
  })
}

export type VitalsRecord = Extract<TraceRecord, { readonly _tag: 'Vitals' }>

export type ServerTrace = {
  readonly tracer: Tracer.Tracer
  readonly write: (record: TraceRecord) => void
  readonly latestVitals: () => VitalsRecord | undefined
  readonly openSpans: () => Iterable<Tracer.Span>
  readonly forgetThreads: (threads: ReadonlyArray<string>) => Effect.Effect<void>
}

const makeTraceWriter = Effect.fnUntraced(function* (
  file: string,
  rotateAt: number,
  queueCapacity: number,
) {
  const fs = yield* FileSystem.FileSystem
  const queue = yield* Queue.bounded<TraceEntry, Cause.Done>(queueCapacity)
  const forgotten = new Set<string>()
  let failing = false

  let size = yield* fs.stat(file).pipe(
    Effect.map((info) => Number(info.size)),
    Effect.orElseSucceed(() => 0),
  )

  const append = Effect.fnUntraced(function* (text: string) {
    const bytes = Buffer.byteLength(text)

    if (size > 0 && size + bytes > rotateAt) {
      yield* fs.rename(file, rotatedTraceFile(file))

      size = 0
    }

    yield* appendPrivateFile(file, text)

    size += bytes
  })

  const isForgotten = (record: TraceRecord) =>
    record._tag === 'Span' &&
    typeof record.attributes['threadId'] === 'string' &&
    forgotten.has(record.attributes['threadId'])

  const purge = Effect.fnUntraced(function* (path: string) {
    const text = yield* fs.readFileString(path).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === 'NotFound',
        () => Effect.succeed(''),
      ),
    )

    const kept = text
      .split('\n')
      .filter((line) => line !== '' && !Option.exists(decodeLine(line), isForgotten))
      .map((line) => `${line}\n`)
      .join('')

    if (kept === text) {
      return
    }

    const draft = `${path}.draft`

    yield* fs.remove(draft, { force: true })

    yield* fs.writeFileString(draft, kept, { flag: 'wx', mode: 0o600 })

    yield* fs.rename(draft, path)

    if (path === file) {
      size = Buffer.byteLength(kept)
    }
  })

  const forget = (requests: ReadonlyArray<ForgetThreads>) =>
    Effect.forEach([rotatedTraceFile(file), file], purge, { discard: true }).pipe(
      Effect.catch((error) =>
        Effect.logWarning('Could not remove deleted threads from the server trace.', { error }),
      ),
      Effect.ensuring(
        Effect.forEach(requests, ({ done }) => Deferred.succeed(done, undefined), {
          discard: true,
        }),
      ),
    )

  const writeRecords = (records: ReadonlyArray<TraceRecord>) =>
    append(records.map((record) => `${encodeLine(record)}\n`).join('')).pipe(
      Effect.matchEffect({
        onSuccess: () =>
          Effect.sync(() => {
            failing = false
          }),
        onFailure: (error) => {
          if (failing) {
            return Effect.void
          }

          failing = true

          return Effect.logWarning('Could not write the server trace. Dropping trace records.', {
            error,
          })
        },
      }),
    )

  const writeBatch = (entries: ReadonlyArray<TraceEntry>) => {
    const requests = entries.filter((entry) => entry._tag === 'ForgetThreads')

    requests.forEach(({ threads }) => threads.forEach((thread) => forgotten.add(thread)))

    const records = entries.filter(
      (entry): entry is TraceRecord => entry._tag !== 'ForgetThreads' && !isForgotten(entry),
    )

    return Effect.andThen(
      records.length === 0 ? Effect.void : writeRecords(records),
      requests.length === 0 ? Effect.void : forget(requests),
    )
  }

  const forgetThreads = (threads: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const done = yield* Deferred.make<void>()

      const accepted = yield* Queue.offer(queue, { _tag: 'ForgetThreads', threads, done })

      if (!accepted) {
        return yield* Effect.logWarning('Trace writer closed before thread cleanup.')
      }

      yield* Deferred.await(done)
    }).pipe(Effect.uninterruptible)

  const writer = yield* Queue.takeAll(queue).pipe(
    Effect.flatMap((entries) => Effect.uninterruptible(writeBatch(entries))),
    Effect.forever,
    Effect.catchCause(() => Effect.void),
    Effect.withTracerEnabled(false),
    Effect.forkScoped,
  )

  yield* Effect.addFinalizer(() =>
    Queue.end(queue).pipe(Effect.andThen(Fiber.await(writer)), Effect.asVoid),
  )

  return {
    write: (record: TraceRecord) => Queue.offerUnsafe(queue, record),
    forgetThreads,
  }
})

export const makeServerTrace = Effect.fnUntraced(function* (
  file: string,
  rotateAt: number = rotationBytes,
) {
  const diagnostics = yield* makeTraceWriter(file, rotateAt, 10_000)
  const recoveries = yield* makeTraceWriter(recoveryTraceFile(file), recoveryRotationBytes, 64)
  const open = new Set<Tracer.Span>()
  let latestVitals: VitalsRecord | undefined

  const write = (record: TraceRecord) => {
    if (record._tag === 'Vitals') {
      latestVitals = record
    } else if (record.name === workspaceRecoverySpan) {
      recoveries.write(record)

      return
    }

    diagnostics.write(record)
  }

  const ended = (span: RecordedSpan) => {
    open.delete(span)

    Option.map(spanRecord(span), write)
  }

  const tracer = Tracer.make({
    span: (options) => {
      const span = new RecordedSpan(options, ended)

      open.add(span)

      return span
    },
  })

  return {
    tracer,
    write,
    latestVitals: () => latestVitals,
    openSpans: () => open.values(),
    forgetThreads: diagnostics.forgetThreads,
  } satisfies ServerTrace
})
