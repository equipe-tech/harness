import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import type { Workspace } from '@harness/contracts/workspace-rpc'
import { confirmWorkspaceFrame, WireWorkspace } from '@harness/contracts/workspace-sync'
import type { WorkspaceState } from '@harness/contracts/workspace-sync'
import {
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import { Clock, Console, Effect, Equal, FileSystem, Number, Schema, Stream } from 'effect'

import { makeThreadChanges } from '../src/thread-changes.ts'
import { workspaceFrames } from '../src/workspace-stream.ts'
import { makeWorkspaceFeed } from '../src/workspace-watch.ts'
import { localWorkspace, WorkspaceReader } from '../src/workspace.ts'

const incremental = Bun.argv.includes('--incremental')
const smoke = Bun.argv.includes('--smoke')
const updates = smoke ? 3 : 100
const recoveries = smoke ? 2 : 20
const target = ThreadId.make('thread-0')

const seed = Effect.fnUntraced(function* (threads: number) {
  const catalog = yield* ThreadCatalog

  for (let index = 0; index < threads; index++) {
    yield* catalog.create({
      startId: ThreadId.make(`thread-${index}`),
      cwd: '/project',
      systemPrompt: '',
      model: 'gpt-6.2-sol',
      thinking: 'medium',
      speed: 'standard',
    })
  }
})

const codec = Schema.fromJsonString(WireWorkspace)
const encode = Schema.encodeSync(codec)
const decode = Schema.decodeSync(codec)
const encoder = new TextEncoder()
const decoder = new TextDecoder()

type Frame = typeof codec.Type

const measureFrame = Effect.fnUntraced(function* (
  frame: Frame,
  start: number,
  previous: WorkspaceState | undefined,
  resuming: boolean,
) {
  const observed = performance.now()
  const bytes = encoder.encode(encode(frame))
  const serialized = performance.now()
  const state = yield* confirmWorkspaceFrame(previous, decode(decoder.decode(bytes)), resuming)
  const decoded = performance.now()

  if (!state) {
    throw new Error('Invalid workspace frame')
  }

  return {
    state,
    sample: {
      fullSnapshots: !frame.sync || frame.sync._tag === 'Snapshot' ? 1 : 0,
      transmittedThreads: frame.threads.length,
      bytes: bytes.byteLength,
      observedMs: observed - start,
      serializeMs: serialized - observed,
      decodeMs: decoded - serialized,
      throughDecodeMs: decoded - start,
    },
  }
})

const changedThreads = (previous: Workspace | undefined, next: Workspace) => {
  const rows = new Map(previous?.threads.map((row) => [row.id, row]))
  let changed = 0

  for (const row of next.threads) {
    if (!Equal.equals(rows.get(row.id), row)) {
      changed++
    }

    rows.delete(row.id)
  }

  return changed + rows.size
}

type Sample = Effect.Success<ReturnType<typeof measureFrame>>['sample'] & {
  readonly changedThreads: number
}

const percentiles = (values: Array<number>) => {
  const sorted = values.toSorted((a, b) => a - b)
  const rank = (fraction: number) => sorted[Math.ceil(fraction * sorted.length) - 1]

  return { p50: rank(0.5), p95: rank(0.95), p99: rank(0.99), max: sorted.at(-1) }
}

const summarize = (samples: ReadonlyArray<Sample>) => {
  const values = (field: keyof Sample) => samples.map((sample) => sample[field])

  return {
    frames: samples.length,
    fullSnapshots: Number.sumAll(values('fullSnapshots')),
    transmittedThreads: Number.sumAll(values('transmittedThreads')),
    changedThreads: Number.sumAll(values('changedThreads')),
    totalBytes: Number.sumAll(values('bytes')),
    bytesPerFrame: percentiles(values('bytes')),
    observedMs: percentiles(values('observedMs')),
    serializeMs: percentiles(values('serializeMs')),
    decodeMs: percentiles(values('decodeMs')),
    throughDecodeMs: percentiles(values('throughDecodeMs')),
  }
}

const measure = Effect.fnUntraced(function* (threads: number) {
  yield* seed(threads)

  const catalog = yield* ThreadCatalog
  const reader = yield* WorkspaceReader
  const changes = makeThreadChanges(yield* Clock.currentTimeMillis)
  const watch = yield* makeWorkspaceFeed(reader, changes)
  let previous: WorkspaceState | undefined

  const expectedChanges = (title: string | undefined) =>
    previous === undefined ? threads : title === undefined ? 0 : 1

  const record = Effect.fnUntraced(function* (
    frames: ReadonlyArray<Frame>,
    start: number,
    title: string | undefined,
    resuming: boolean,
  ): Effect.fn.Return<Sample> {
    const [frame] = frames

    if (frame === undefined || frames.length !== 1) {
      throw new Error('Expected one workspace frame per pull')
    }

    const { state, sample } = yield* measureFrame(frame, start, previous, resuming)

    const { workspace } = state
    const changed = changedThreads(previous?.workspace, workspace)
    const row = workspace.threads.find(({ id }) => id === target)

    if (
      workspace.threads.length !== threads ||
      changed !== expectedChanges(title) ||
      row === undefined ||
      (title !== undefined && row.title !== title)
    ) {
      throw new Error('Unexpected workspace after subscription or rename')
    }

    previous = state

    return { ...sample, changedThreads: changed }
  })

  const rename = Effect.fnUntraced(function* (index: number) {
    const title = `Revision ${String(index).padStart(3, '0')} ✓`

    if (!(yield* catalog.organization.rename(target, title))) {
      return yield* Effect.die('Missing benchmark thread')
    }

    return title
  })

  const subscribe = Effect.fnUntraced(function* (title?: string) {
    const start = performance.now()

    const header =
      incremental && previous?.cursor?.checkpoint ? JSON.stringify(previous.cursor) : undefined

    const pull = yield* Stream.toPull(
      incremental ? workspaceFrames(watch, reader.journal, header) : watch.watch,
    )

    return { pull, first: yield* record(yield* pull, start, title, header !== undefined) }
  })

  const initialAndUpdates = yield* Effect.gen(function* () {
    const { pull, first } = yield* subscribe()
    const samples: Array<Sample> = []

    for (let index = 1; index <= updates; index++) {
      const title = yield* rename(index)
      const published = performance.now()

      changes.publish(target, 'Interactive')

      samples.push(yield* record(yield* pull, published, title, false))
    }

    return { initial: first, updates: summarize(samples) }
  }).pipe(Effect.scoped)

  const recovery: Array<Sample> = []

  for (let index = 1; index <= recoveries; index++) {
    const title = yield* rename(updates + index)
    const { first } = yield* subscribe(title).pipe(Effect.scoped)

    recovery.push(first)
  }

  const unchanged: Array<Sample> = []

  for (let index = 0; index < recoveries; index++) {
    const { first } = yield* subscribe().pipe(Effect.scoped)

    unchanged.push(first)
  }

  yield* Console.log(
    JSON.stringify({
      protocol: incremental ? 'incremental' : 'legacy',
      threads,
      ...initialAndUpdates,
      recovery: summarize(recovery),
      unchanged: summarize(unchanged),
    }),
  )
})

const benchmark = Effect.fnUntraced(function* (threads: number) {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-workspace-sync-' })
  const filename = join(directory, 'threads.sqlite')

  yield* measure(threads).pipe(
    Effect.scoped,
    Effect.provide(localWorkspace(filename, yield* makeThreadAuthority)),
    Effect.provide(ThreadStore.sqlite(filename)),
    Effect.provide(threadCatalogLayer(filename)),
    Effect.provide(threadDatabaseWorkers(filename)),
  )
})

for (const threads of [500, 2000]) {
  await benchmark(threads).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('60 seconds'),
    Effect.runPromise,
  )
}
