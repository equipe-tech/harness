import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { Workspace } from '@harness/contracts/workspace-sync'
import { Effect, Option, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { runTimed } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { makeWorkspaceBases } from './workspace-bases.ts'
import { workspaceFrames } from './workspace-stream.ts'
import { makeWorkspaceFeed } from './workspace-watch.ts'

const list = (title: string, padding = ''): Workspace => ({
  preview: false,
  threads: ['a', 'b'].map((id) => ({
    id: ThreadId.make(id),
    title: id === 'a' ? title : 'fixed',
    project: '/repo',
    projectName: id === 'b' && padding ? padding : 'Project',
    status: 'Idle',
    provider: 'Codex',
    lastActivityAt: null,
  })),
})

test('a queued publication uses the edit to its own list in either pull order', () =>
  Effect.gen(function* () {
    const { publish, acquireBase } = makeWorkspaceBases()
    const first = yield* acquireBase
    const second = yield* acquireBase
    const third = yield* acquireBase
    const start = list('A')
    const queued = list('B')
    const latest = list('C')

    publish(start, true)

    first(start)

    second(start)

    third(start)

    publish(queued, true)

    publish(latest, true)

    expect(first(queued).delta?.threads.map((row) => row.title)).toEqual(['B'])
    expect(second(latest).delta?.threads.map((row) => row.title)).toEqual(['C'])
    expect(third(queued).delta?.threads.map((row) => row.title)).toEqual(['B'])
  }).pipe(Effect.scoped, Effect.runPromise))

test('a resumed watch skips two publications, resets once and continues from the new snapshot', () =>
  Effect.gen(function* () {
    const changes = makeThreadChanges()
    const checkpoint = { epoch: 'a'.repeat(32), sequence: 1 }
    let current = list('before', 'x'.repeat(4 * 1024 * 1024))
    const feed = yield* makeWorkspaceFeed({ readWorkspace: () => Effect.succeed(current) }, changes)
    const header = JSON.stringify({ epoch: 'watch', sequence: 1, fingerprint: 'base', checkpoint })

    const journal = {
      checkpoint: () => checkpoint,
      proof: () => Effect.succeed(Option.some('a'.repeat(64))),
      read: () => Effect.succeed({ cursor: checkpoint, changes: [] }),
    }

    const resumed = yield* Stream.toPull(workspaceFrames(feed, journal, header))

    expect((yield* resumed)[0].sync?._tag).toBe('Synchronized')

    const legacy = yield* Stream.toPull(feed.watch)

    yield* legacy

    for (const title of ['skipped', 'latest']) {
      current = list(title)

      changes.publishWorkspace()

      yield* TestClock.adjust('250 millis')

      yield* legacy
    }

    const [reset] = yield* resumed

    expect(reset.sync?._tag).toBe('Snapshot')
    expect(reset.threads.map((row) => row.title)).toEqual(['latest', 'fixed'])

    current = list('next')

    changes.publishWorkspace()

    yield* TestClock.adjust('250 millis')

    const [next] = yield* resumed

    expect(next.sync).toMatchObject({ _tag: 'Delta', from: reset.sync?.cursor })
    expect(next.threads.map((row) => row.title)).toEqual(['next'])
  }).pipe(runTimed, Effect.runPromise))

test('publication charges the sum of older lists even when all incremental readers pause', () =>
  Effect.gen(function* () {
    const { publish, acquireBase } = makeWorkspaceBases()
    const first = yield* acquireBase
    const second = yield* acquireBase
    const padding = 'x'.repeat(2 * 1024 * 1024)
    const a = list('a', padding)
    const b = list('b', padding)
    const c = list('c')

    publish(a, true)

    first(a)

    publish(b, true)

    second(b)

    publish(c, true)

    expect(first(c).base === undefined).toBe(true)
    expect(second(c).base === b).toBe(true)
  }).pipe(Effect.scoped, Effect.runPromise))
