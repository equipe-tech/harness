import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { confirmWorkspaceFrame } from '@harness/contracts/workspace-sync'
import type { Workspace, WorkspaceState } from '@harness/contracts/workspace-sync'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import {
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Exit, FileSystem, Layer, Random, Stream } from 'effect'

import { run } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { workspaceFrames } from './workspace-stream.ts'
import { makeWorkspaceFeed } from './workspace-watch.ts'
import { workspaceWrites } from './workspace-writes.fixture.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

const openServer = (filename: string, authority: ThreadAuthority) =>
  Layer.build(
    Layer.mergeAll(
      localWorkspace(filename, authority),
      ThreadStore.sqlite(filename),
      threadCatalogLayer(filename),
    ).pipe(Layer.provide(threadDatabaseWorkers(filename))),
  )

const makeTally = () => {
  const counts = new Map<string, number>()

  return {
    counts,
    add: (name: string) => counts.set(name, (counts.get(name) ?? 0) + 1),
  }
}

const succeeds = (write: Effect.Effect<unknown, unknown>) =>
  Effect.map(Effect.exit(write), Exit.isSuccess)

const keepsSummaries = (before: Workspace | undefined, after: Workspace) => {
  const known = new Set(before?.threads)

  return after.threads.some((thread) => known.has(thread))
}

test('random writes keep the reused list and a resuming client equal to a full read', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const filename = join(yield* fs.makeTempDirectoryScoped(), 'workspace.sqlite')
      const writes = makeTally()
      const reads = makeTally()
      const frames = makeTally()
      let count = 0
      let client: WorkspaceState | undefined

      const serve = Effect.gen(function* () {
        const authority = yield* makeThreadAuthority
        const server = yield* openServer(filename, authority)
        const reader = Context.get(server, WorkspaceReader)

        const full = Context.get(
          yield* Layer.build(localWorkspace(filename, authority)),
          WorkspaceReader,
        )

        const feed = yield* makeWorkspaceFeed(reader, makeThreadChanges())
        using external = new Database(filename)
        let previous: Workspace | undefined

        const catalog = Context.get(server, ThreadCatalog)
        const store = Context.get(server, ThreadStore)
        const steps = Object.entries(workspaceWrites(catalog, store, external, () => ++count))

        const resume = Effect.gen(function* () {
          const header = client?.cursor && JSON.stringify(client.cursor)
          const pull = yield* Stream.toPull(workspaceFrames(feed, reader.journal, header))
          const [frame] = yield* pull

          frames.add(frame.sync?._tag ?? 'Unsynchronized')

          client = yield* confirmWorkspaceFrame(client, frame, client !== undefined)

          return client?.workspace
        }).pipe(Effect.scoped)

        const rounds = yield* Effect.replicateEffect(Random.shuffle(steps), 4)

        for (const [step, [name, write]] of rounds.flat().entries()) {
          if (yield* succeeds(write)) {
            writes.add(name)
          }

          const expected = yield* full.readWorkspace()
          const actual = yield* reader.readWorkspace()
          const resumes = (yield* Random.nextIntBetween(1, 4)) === 1
          const lists = resumes ? [actual, yield* resume] : [actual]

          expect({ step, name, lists }).toEqual({ step, name, lists: lists.map(() => expected) })

          reads.add(keepsSummaries(previous, actual) ? 'Reused' : 'Fresh')

          previous = actual
        }

        return steps.map(([name]) => name)
      }).pipe(Effect.scoped)

      yield* serve

      const names = yield* serve

      expect([...writes.counts.keys()].toSorted()).toEqual(names.toSorted())
      expect([...reads.counts.keys()].toSorted()).toEqual(['Fresh', 'Reused'])
      expect([...frames.counts.keys()].toSorted()).toEqual(['Delta', 'Snapshot', 'Synchronized'])
    }).pipe(Random.withSeed('workspace')),
  ))
