import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Redacted, Stream } from 'effect'

import { access, setup } from './attachments.fixture.ts'
import { runTimed } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { workspaceStream } from './workspace-rpc.fixture.ts'
import { workspaceFrames } from './workspace-stream.ts'
import { makeWorkspaceFeed } from './workspace-watch.ts'

test('only an opted-in socket receives a single replacement row after a thread rename', () =>
  Effect.gen(function* () {
    const { id, rpc, url } = yield* setup()
    const authorization = `Bearer ${Redacted.value(access)}`

    const watch = (headers: Record<string, string>) =>
      Stream.toPull(workspaceStream(url, (client) => client.WatchWorkspace(undefined, { headers })))

    const legacy = yield* watch({ authorization })
    const incremental = yield* watch({ authorization, 'x-harness-workspace-sync': '1' })
    const [before] = yield* legacy
    const [snapshot] = yield* incremental

    expect(before.sync).toBeUndefined()
    expect(snapshot.sync?._tag).toBe('Snapshot')
    expect(snapshot.threads).toEqual(before.threads)

    yield* rpc.RenameThread({ id, title: 'New name' })

    const [full] = yield* legacy
    const [delta] = yield* incremental

    expect(full.sync).toBeUndefined()
    expect(full.threads).toHaveLength(3)
    expect(delta.sync).toMatchObject({ _tag: 'Delta', from: snapshot.sync?.cursor, removals: [] })
    expect(delta.threads).toEqual(full.threads.filter((thread) => thread.id === id))
    expect(delta.threads[0]?.title).toBe('New name')
  }).pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('a slow subscriber receives both edits from its own base after skipping the intermediate list', () =>
  Effect.gen(function* () {
    const changes = makeThreadChanges()

    let threads: ReadonlyArray<ThreadSummary> = ['a', 'b', 'c', 'd'].map((id) => ({
      id: ThreadId.make(id),
      project: '/project',
      projectName: 'Project',
      provider: 'Codex',
      title: id,
      status: 'Idle',
      lastActivityAt: null,
    }))

    const readWorkspace = () => Effect.sync(() => ({ threads, preview: false }))
    const watch = yield* makeWorkspaceFeed({ readWorkspace }, changes)
    const frames = workspaceFrames(watch, undefined)
    const fast = yield* Stream.toPull(frames)
    const slow = yield* Stream.toPull(frames)
    const [first] = yield* fast
    const [base] = yield* slow

    expect(first.sync?._tag).toBe('Snapshot')
    expect(base.sync?._tag).toBe('Snapshot')
    expect(first.sync?.cursor).not.toEqual(base.sync?.cursor)

    for (const id of ['a', 'b']) {
      threads = threads.map((row) => (row.id === id ? { ...row, title: id.toUpperCase() } : row))

      changes.publishWorkspace()

      const [next] = yield* fast

      expect(next.threads.map((row) => row.id)).toEqual([ThreadId.make(id)])
    }

    const [latest] = yield* slow

    expect(latest.sync).toMatchObject({ _tag: 'Delta', from: base.sync?.cursor, indices: [0, 1] })
    expect(latest.threads.map((row) => row.title)).toEqual(['A', 'B'])
  }).pipe(runTimed, Effect.runPromise))
