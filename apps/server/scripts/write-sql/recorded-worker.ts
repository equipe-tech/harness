import { Database } from 'bun:sqlite'

import { Predicate } from 'effect'

import type {
  AppendWrite,
  WorkerInbound,
  WorkerRequest,
  WorkerResponse,
} from '../../../../packages/agent-loop/src/database-protocol.ts'
import { appendOutcome, saveTrace, tableDigests } from './writer-trace.ts'
import type { TraceStep, TraceWrite } from './writer-trace.ts'

type Reply = Extract<WorkerResponse, { readonly id: number }>

const portableWrite = (write: AppendWrite): TraceWrite => {
  const { cell, ...rest } = write

  if (cell?._tag !== 'Commit') {
    return cell === undefined ? rest : { ...rest, cell }
  }

  const { stop, ...commit } = cell

  return { ...rest, cell: { ...commit, stopped: Atomics.load(new Int32Array(stop), 0) !== 0 } }
}

const readDatabase = <A>(filename: string, read: (db: Database) => A) => {
  using db = new Database(filename, { readonly: true })

  return read(db)
}

const traceStep = (request: WorkerRequest, reply: Reply): TraceStep | undefined => {
  switch (request._tag) {
    case 'Append':
      return {
        _tag: 'Append',
        group: request.group.map(portableWrite),
        outcomes: reply._tag === 'Append' ? reply.value.map(appendOutcome) : [],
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

const makeRecording = (filename: string, output: string) => {
  const pending = new Map<number, WorkerRequest>()
  const steps: Array<TraceStep> = []
  let start: Uint8Array | undefined

  const requireIdle = () => {
    if (pending.size > 0) {
      throw new Error('The writer had unanswered requests at a trace boundary')
    }
  }

  return {
    sent: (request: WorkerRequest) => {
      if (request._tag === 'Close') {
        requireIdle()

        if (start !== undefined) {
          saveTrace(output, { start, steps, tables: readDatabase(filename, tableDigests) })
        }

        return
      }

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
    private recording: ReturnType<typeof makeRecording> | undefined

    override postMessage(
      message: unknown,
      options?: Array<Bun.Transferable> | Bun.StructuredSerializeOptions,
    ) {
      if (isInbound(message)) {
        this.record(message)
      }

      if (Array.isArray(options)) {
        super.postMessage(message, options)
      } else {
        super.postMessage(message, options)
      }
    }

    private record(message: WorkerInbound) {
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
