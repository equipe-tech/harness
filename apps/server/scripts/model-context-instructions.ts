import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { InstructionFile, ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'

import type { ToolSet } from './model-context-inputs.ts'
import type { InstructionRuntime, OperationFunctions } from './model-context-operations.ts'

type InstructionRequest = {
  readonly round: number
  readonly delivered: ReadonlyArray<readonly [string, string]>
}

type FoundFile = Omit<InstructionFile, 'changed'>

type Recording = {
  readonly touched: Array<ReadonlyArray<string>>
  readonly appended: Array<ThreadEventData>
  found: number
}

const workingDirectory = '/model-context/workspace'

const pathHash = (path: string) => {
  let hash = 0x81_1c_9d_c5

  for (const character of path) {
    hash = Math.imul(hash ^ (character.codePointAt(0) ?? 0), 0x01_00_01_93) >>> 0
  }

  return hash
}

const parentDirectories = (path: string) => {
  const parts = path.split('/').filter((part) => part !== '' && part !== '.')

  return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'))
}

const derivedFile = (directory: string, round: number): FoundFile => {
  const path = `${directory}/AGENTS.md`

  return {
    path,
    text:
      pathHash(path) % 3 === 0
        ? `Instructions for ${directory}, revision ${round}.`
        : `Instructions for ${directory}.`,
  }
}

const foundFiles = (touched: ReadonlyArray<string>, { round, delivered }: InstructionRequest) => {
  const files = new Map<string, FoundFile>()

  for (const directory of new Set(touched.flatMap(parentDirectories))) {
    const file = derivedFile(directory, round)

    files.set(file.path, file)
  }

  for (const [path, text] of delivered) {
    const kept = (pathHash(path) + round) % 2 === 0

    files.set(path, { path, text: kept ? text : `${text}\n\nRevision ${round}.` })
  }

  return [...files.values()]
}

export const makeInstructionProbe = (
  runtime: InstructionRuntime,
  instructionLoader: OperationFunctions['instructionLoader'],
  fileOperations: ToolSet['fileOperations'],
  threadId: ThreadId,
) => {
  const { Effect, Layer, ThreadStore, ToolWorkingDirectory, DirectoryInstructions } = runtime

  if (DirectoryInstructions === undefined) {
    return undefined
  }

  let recording: Recording = { touched: [], appended: [], found: 0 }
  let request: InstructionRequest = { round: 0, delivered: [] }
  let next = 1

  const append = (_thread: ThreadId, data: ThreadEventData) => {
    recording.appended.push(data)

    const event: ThreadEvent = { ...data, sequence: next, recordedAt: null }

    next += 1

    return Effect.succeed(event)
  }

  const find = (_directory: string, touched: ReadonlyArray<string>) => {
    const files = foundFiles(touched, request)

    recording.touched.push(touched)

    recording.found += files.length

    return Effect.succeed(files)
  }

  const loader = Effect.runSync(
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const directories = yield* ToolWorkingDirectory

      return yield* instructionLoader(store, directories, fileOperations)
    }).pipe(
      Effect.provideService(DirectoryInstructions, DirectoryInstructions.of({ find })),
      Effect.provide(
        Layer.merge(
          Layer.mock(ThreadStore)({ append }),
          ToolWorkingDirectory.layer(workingDirectory),
        ),
      ),
    ),
  )

  return (events: ReadonlyArray<ThreadEvent>, runId: RunId, current: InstructionRequest) => {
    recording = { touched: [], appended: [], found: 0 }

    request = current

    next = (events.at(-1)?.sequence ?? 0) + 1

    const loaded = Effect.runSync(loader(threadId, runId, events))

    return { ...recording, events: loaded }
  }
}
