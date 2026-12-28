import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Effect, Option, Redacted, Stream } from 'effect'
import { TestClock } from 'effect/testing'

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

    const incremental = yield* watch({
      authorization,
      'x-harness-workspace-sync': '1',
      'x-harness-side-chats': '1',
    })

    const syncOnly = yield* watch({ authorization, 'x-harness-workspace-sync': '1' })

    const [before] = yield* legacy
    const [snapshot] = yield* incremental
    const [syncOnlyStart] = yield* syncOnly

    expect(before.sync).toBeUndefined()
    expect(snapshot.sync?._tag).toBe('Snapshot')
    expect(snapshot.threads).toEqual(before.threads)
    expect(syncOnlyStart.sync?._tag).toBe('Snapshot')

    yield* rpc.RenameThread({ id, title: 'New name' })

    const [full] = yield* legacy
    const [delta] = yield* incremental
    const [syncOnlyNext] = yield* syncOnly

    expect(full.sync).toBeUndefined()
    expect(full.threads).toHaveLength(3)
    expect(delta.sync).toMatchObject({ _tag: 'Delta', from: snapshot.sync?.cursor, removals: [] })
    expect(delta.threads).toEqual(full.threads.filter((thread) => thread.id === id))
    expect(delta.threads[0]?.title).toBe('New name')

    expect(syncOnlyNext.sync).toMatchObject({
      _tag: 'Delta',
      from: syncOnlyStart.sync?.cursor,
      removals: [],
    })

    expect(syncOnlyNext.threads.map((thread) => thread.id)).toEqual([id])
    expect(syncOnlyNext.threads[0]?.title).toBe('New name')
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

test.each([{ pressure: 'count', versions: 9, title: 'before' }])(
  'resets only the lagging base under $pressure pressure and resumes deltas from its replacement',
  ({ versions, title }) =>
    Effect.gen(function* () {
      const changes = makeThreadChanges()

      const initial: ThreadSummary = {
        id: ThreadId.make('a'),
        project: '/project',
        projectName: 'Project',
        provider: 'Codex',
        title,
        status: 'Idle',
        lastActivityAt: null,
      }

      const fixed = { ...initial, id: ThreadId.make('b'), title: 'fixed' }
      let current = initial

      const feed = yield* makeWorkspaceFeed(
        {
          readWorkspace: () => Effect.succeed({ threads: [current, fixed], preview: false }),
        },
        changes,
      )

      const frames = workspaceFrames(feed, undefined)
      const fast = yield* Stream.toPull(frames)
      const slow = yield* Stream.toPull(frames)

      yield* fast

      yield* slow

      const advance = Effect.fnUntraced(function* (index: number) {
        current = { ...initial, title: String(index) }

        changes.publishWorkspace()

        yield* TestClock.adjust('250 millis')

        const [delta] = yield* fast

        expect(delta.sync?._tag).toBe('Delta')
        expect(delta.threads.map((row) => row.title)).toEqual([String(index)])
      })

      for (let index = 1; index < versions; index++) {
        yield* advance(index)

        if (index < versions - 1) {
          const paused = yield* Stream.toPull(frames)

          yield* paused
        }
      }

      const [reset] = yield* slow

      expect(reset.sync?._tag).toBe('Snapshot')
      expect(reset.threads).toEqual([current, fixed])

      yield* advance(versions)

      const [next] = yield* slow

      expect(next.sync).toMatchObject({ _tag: 'Delta', from: reset.sync?.cursor })
      expect(next.threads).toEqual([current])
    }).pipe(runTimed, Effect.runPromise),
)

const row = (id: string, title: string): ThreadSummary => ({
  id: ThreadId.make(id),
  project: '/project',
  projectName: 'Project',
  provider: 'Codex',
  title,
  status: 'Idle',
  lastActivityAt: null,
})

const chat = (title: string): ThreadSummary => ({
  ...row('side', title),
  coordinator: ThreadId.make('a'),
  sideChat: { access: 'ReadOnly' },
})

test('a client without side chats gets its own snapshots, deltas and resumes', () =>
  Effect.gen(function* () {
    const changes = makeThreadChanges()
    const checkpoint = { epoch: 'a'.repeat(32), sequence: 1 }

    let threads = [row('a', 'a'), chat('Why?'), row('b', 'b'), row('c', 'c')]

    const readWorkspace = () => Effect.sync(() => ({ threads, preview: false }))
    const { withoutSideChats } = yield* makeWorkspaceFeed({ readWorkspace }, changes)

    const journal = {
      checkpoint: (workspace: Workspace) =>
        workspace.threads === threads ? checkpoint : undefined,
      proof: () => Effect.succeed(Option.some('a'.repeat(64))),
      read: () => Effect.succeed({ cursor: checkpoint, changes: [] }),
    }

    const header = JSON.stringify({ epoch: 'watch', sequence: 1, fingerprint: 'base', checkpoint })
    const frames = yield* Stream.toPull(workspaceFrames(withoutSideChats, journal))
    const [first] = yield* frames

    const publish = (...next: typeof threads) => {
      threads = next

      changes.publishWorkspace()

      return TestClock.adjust('250 millis')
    }

    const resumed = Effect.gen(function* () {
      const [frame] = yield* yield* Stream.toPull(
        workspaceFrames(withoutSideChats, journal, header),
      )

      return frame
    }).pipe(Effect.scoped)

    expect(first.sync).toMatchObject({ _tag: 'Snapshot' })
    expect(first.sync?.cursor.checkpoint).toBeUndefined()
    expect(first.threads.map(({ id }) => String(id))).toEqual(['a', 'b', 'c'])

    yield* publish(row('a', 'a'), chat('Changed'), row('b', 'b'), row('c', 'c'))

    yield* publish(row('a', 'a'), chat('Changed'), row('b', 'B'), row('c', 'c'))

    const [next] = yield* frames

    expect(next.sync).toMatchObject({
      _tag: 'Delta',
      from: first.sync?.cursor,
      indices: [1],
      removals: [],
    })

    expect(next.threads.map(({ title }) => title)).toEqual(['B'])

    const fallback = yield* resumed

    expect(fallback.sync?._tag).toBe('Snapshot')
    expect(fallback.threads.map(({ id }) => String(id))).toEqual(['a', 'b', 'c'])

    yield* publish(row('a', 'a'), row('b', 'B'), row('c', 'c'))

    expect((yield* resumed).sync?._tag).toBe('Synchronized')
  }).pipe(runTimed, Effect.runPromise))
