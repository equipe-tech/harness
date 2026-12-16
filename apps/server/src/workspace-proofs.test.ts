import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { workspaceProof } from '@harness/contracts/workspace-sync'
import type { Workspace, WorkspaceCheckpoint } from '@harness/contracts/workspace-sync'
import { Deferred, Effect, Fiber, Stream } from 'effect'

import { makeWorkspaceBases } from './workspace-bases.ts'
import { makeWorkspaceProofs } from './workspace-proofs.ts'
import { workspaceFrames } from './workspace-stream.ts'

test('resumes share a pending and completed digest only for the exact projected list', () =>
  Effect.gen(function* () {
    const threads: Workspace['threads'] = ['one', 'two'].map((id) => ({
      id: ThreadId.make(id),
      project: '/project',
      projectName: 'Project',
      title: id,
      provider: 'Codex',
      status: 'Idle',
      lastActivityAt: null,
    }))

    const workspace = { threads, preview: false }
    const other = { threads: [...threads], preview: false }
    const checkpoint = { epoch: 'a'.repeat(32), sequence: 2 }
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const hashed: Array<Workspace['threads']> = []

    const proof = yield* makeWorkspaceProofs((snapshot) =>
      Effect.gen(function* () {
        hashed.push(snapshot.threads)

        if (snapshot.threads === threads) {
          yield* Deferred.succeed(started, undefined)

          yield* Deferred.await(release)
        }

        return yield* workspaceProof(snapshot)
      }),
    )

    const journal = {
      checkpoint: () => checkpoint,
      proof,
      read: (from: WorkspaceCheckpoint) =>
        Effect.succeed({
          cursor: checkpoint,
          changes: from.sequence === 2 ? [] : [{ kind: 'Thread', id: 'one' } as const],
        }),
    }

    const resume = Effect.fnUntraced(function* (snapshot: Workspace, sequence: number) {
      const feed = {
        watch: Stream.empty,
        fresh: Stream.make(snapshot),
        acquireBase: makeWorkspaceBases().acquireBase,
      }

      const header = JSON.stringify({
        epoch: 'watch',
        sequence: 1,
        fingerprint: 'base',
        checkpoint: { ...checkpoint, sequence },
      })

      const pull = yield* Stream.toPull(workspaceFrames(feed, journal, header))

      return (yield* pull)[0]
    })

    const first = yield* Effect.forkChild(resume(workspace, 2))

    yield* Deferred.await(started)

    const second = yield* Effect.forkChild(resume({ ...workspace, archiveRevision: 1 }, 1), {
      startImmediately: true,
    })

    const busy = yield* resume(other, 2)
    const busyDelta = yield* resume(other, 1)

    yield* Deferred.succeed(release, undefined)

    const digest = '1ad0b28a3d08d3b37311e1f01f2c9d9a133d705db062fbc2d440d4e0eb0bad0b'

    expect(busy.sync?._tag).toBe('Snapshot')
    expect(busy.threads).toEqual(threads)
    expect(busyDelta.sync?._tag).toBe('Snapshot')
    expect(busyDelta.threads).toEqual(threads)
    expect((yield* Fiber.join(first)).sync).toMatchObject({ _tag: 'Synchronized', proof: digest })
    expect((yield* Fiber.join(second)).sync).toMatchObject({ _tag: 'Delta', proof: digest })

    expect((yield* resume(workspace, 2)).sync).toMatchObject({
      _tag: 'Synchronized',
      proof: digest,
    })

    expect(hashed).toHaveLength(1)
    expect(hashed[0]).toBe(threads)

    expect((yield* resume(other, 1)).sync).toMatchObject({ _tag: 'Delta', proof: digest })
    expect(hashed).toHaveLength(2)
    expect(hashed[1]).toBe(other.threads)
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))
