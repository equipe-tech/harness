import { Database } from 'bun:sqlite'

import { BunFileSystem } from '@effect/platform-bun'
import { Cause, Effect, Predicate } from 'effect'

import type {
  AppendResult,
  AppendWrite,
  WorkerInbound,
  WorkerRequest,
  WorkerResponse,
} from '../../../../packages/agent-loop/src/database-protocol.ts'
import { splitPhases } from './trace-phases.ts'
import { appendOutcome, saveTrace, tableDigests } from './writer-trace.ts'
import type { TraceStep, TraceWrite } from './writer-trace.ts'

type Reply = Extract<WorkerResponse, { readonly id: number }>

const portableWrite = (write: AppendWrite, result: AppendResult | undefined): TraceWrite => {
  const { cell, ...rest } = write

  if (cell?._tag !== 'Commit') {
    return cell === undefined ? rest : { ...rest, cell }
  }

  const receipt = result?._tag === 'Committed' ? result.receipts[0]?.cell : undefined
  const stopped = receipt?._tag === 'Ended' && receipt.event.status === 'Interrupted'

  return { ...rest, cell: { _tag: 'Commit', writes: cell.writes, stopped } }
}

const readDatabase = <A>(filename: string, read: (db: Database) => A) => {
  using db = new Database(filename, { readonly: true })

  return read(db)
}

const traceStep = (request: WorkerRequest, reply: Reply): TraceStep | undefined => {
  switch (request._tag) {
    case 'Append':
      if (reply._tag !== 'Append' || reply.value.length !== request.group.length) {
        return undefined
      }

      return {
        _tag: 'Append',
        group: request.group.map((write, index) => portableWrite(write, reply.value[index])),
        outcomes: reply.value.map(appendOutcome),
      }
    case 'Query':
    case 'Values': {
      const { _tag, text, params, safeIntegers } = request

      return { _tag, text, params, safeIntegers, failed: reply._tag === 'Error' }
    }
    default:
      return undefined
  }
}

const movesCheckpoint = (request: WorkerRequest) =>
  request._tag === 'Query' && /^\s*PRAGMA\s+wal_checkpoint/iu.test(request.text)

export const makeRecording = (filename: string, output: string) => {
  const pending = new Map<number, WorkerRequest>()
  const steps: Array<TraceStep> = []
  let start: Uint8Array | undefined
  let failedGroup = false

  const requireIdle = () => {
    if (pending.size > 0) {
      throw new Error('The writer had unanswered requests at a trace boundary')
    }
  }

  const publish = Effect.gen(function* () {
    requireIdle()

    if (failedGroup) {
      throw new Error('Cannot capture a trace: an append group failed')
    }

    if (!start) {
      throw new Error('The writer closed without an append')
    }

    splitPhases(steps, Bun.argv.slice(2))

    yield* saveTrace(output, { start, steps, tables: readDatabase(filename, tableDigests) })
  })

  return {
    publish,
    sent: (request: Exclude<WorkerRequest, { readonly _tag: 'Close' }>) => {
      if (request._tag === 'Append' && start === undefined) {
        requireIdle()

        start = readDatabase(filename, (db) => db.serialize())
      }

      pending.set(request.id, request)
    },
    received: (reply: Reply) => {
      const request = pending.get(reply.id)

      pending.delete(reply.id)

      const step =
        request === undefined || start === undefined || movesCheckpoint(request)
          ? undefined
          : traceStep(request, reply)

      if (step !== undefined) {
        steps.push(step)
      } else if (request?._tag === 'Append') {
        failedGroup = true
      }
    },
  }
}

const isInbound = (message: unknown): message is WorkerInbound =>
  Predicate.hasProperty(message, '_tag')

const writerFile = (message: WorkerInbound) =>
  message._tag === 'Init' && !message.readonly && 'filename' in message
    ? message.filename
    : undefined

export const recordedWorker = (output: string) => {
  let writers = 0

  return class RecordedWorker extends Worker {
    static published = false
    private recording: ReturnType<typeof makeRecording> | undefined

    override postMessage(
      message: unknown,
      options?: Array<Bun.Transferable> | Bun.StructuredSerializeOptions,
    ) {
      if (isInbound(message)) {
        if (message._tag !== 'Close') {
          this.record(message)
        } else if (this.recording) {
          this.finish(this.recording, message)

          return
        }
      }

      if (Array.isArray(options)) {
        super.postMessage(message, options)
      } else {
        super.postMessage(message, options)
      }
    }

    private finish(
      recording: ReturnType<typeof makeRecording>,
      message: Extract<WorkerRequest, { readonly _tag: 'Close' }>,
    ) {
      const close = Effect.matchCause(recording.publish, {
        onFailure: (cause) => {
          process.stderr.write(Cause.pretty(cause) + '\n')
        },
        onSuccess: () => {
          RecordedWorker.published = true
        },
      })

      close.pipe(
        Effect.andThen(Effect.sync(() => super.postMessage(message))),
        Effect.provide(BunFileSystem.layer),
        Effect.runFork,
      )
    }

    private record(message: Exclude<WorkerInbound, { readonly _tag: 'Close' }>) {
      const filename = writerFile(message)

      if (filename !== undefined) {
        writers += 1

        if (writers > 1) {
          throw new Error('The trace covers one writer. The benchmark started another.')
        }

        const recording = makeRecording(filename, output)

        this.recording = recording

        this.addEventListener('message', ({ data }: MessageEvent<Reply>) =>
          recording.received(data),
        )
      } else if (message._tag !== 'Init' && message._tag !== 'Monitor') {
        this.recording?.sent(message)
      }
    }
  }
}
