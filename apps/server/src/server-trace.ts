import { commandProcessSpan, rotatedTraceFile, TraceLine } from '@harness/contracts/server-trace'
import type { SpanAttribute, SpanRecord, TraceRecord } from '@harness/contracts/server-trace'
import { Cause, Effect, Exit, Fiber, FileSystem, Option, Queue, Schema, Tracer } from 'effect'

import { appendPrivateFile } from './private-file.ts'

const rotationBytes = 20 * 1024 * 1024
const queueCapacity = 10_000
const shortSpanMs = 10

const encodeLine = Schema.encodeSync(TraceLine)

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
    span.name !== commandProcessSpan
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

type ServerTrace = {
  readonly tracer: Tracer.Tracer
  readonly write: (record: TraceRecord) => void
  readonly openSpans: () => Iterable<Tracer.Span>
}

export const makeServerTrace = Effect.fnUntraced(function* (
  file: string,
  rotateAt = rotationBytes,
) {
  const fs = yield* FileSystem.FileSystem
  const queue = yield* Queue.dropping<TraceRecord, Cause.Done>(queueCapacity)
  const open = new Set<Tracer.Span>()
  let failing = false

  let size = yield* fs.stat(file).pipe(
    Effect.map((info) => Number(info.size)),
    Effect.orElseSucceed(() => 0),
  )

  const write = (record: TraceRecord) => {
    Queue.offerUnsafe(queue, record)
  }

  const append = Effect.fnUntraced(function* (text: string) {
    const bytes = Buffer.byteLength(text)

    if (size > 0 && size + bytes > rotateAt) {
      yield* fs.rename(file, rotatedTraceFile(file))

      size = 0
    }

    yield* appendPrivateFile(file, text)

    size += bytes
  })

  const writeBatch = (records: ReadonlyArray<TraceRecord>) =>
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

  const writer = yield* Queue.takeAll(queue).pipe(
    Effect.flatMap((records) => Effect.uninterruptible(writeBatch(records))),
    Effect.forever,
    Effect.catchCause(() => Effect.void),
    Effect.withTracerEnabled(false),
    Effect.forkScoped,
  )

  yield* Effect.addFinalizer(() =>
    Queue.end(queue).pipe(Effect.andThen(Fiber.await(writer)), Effect.asVoid),
  )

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

  return { tracer, write, openSpans: () => open.values() } satisfies ServerTrace
})
