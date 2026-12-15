import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { Effect, Redacted, Stream } from 'effect'

import { access, setup } from './attachments.fixture.ts'
import { workspaceStream } from './workspace-rpc.fixture.ts'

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
