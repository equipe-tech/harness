import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, Layer, Redacted, Stream } from 'effect'

import { access, workspaceClient } from './attachments.fixture.ts'
import { previewProjectFolders, previewWorkspace } from './preview-workspace.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { serveWorkspace } from './server.ts'
import { ThreadExecution } from './thread-execution.ts'
import { ThreadGroupStore } from './thread-group-store.ts'
import { workspaceStream } from './workspace-rpc.fixture.ts'
import { localWorkspace } from './workspace.ts'

test('publishes creates, renames and ungrouping to a live workspace and keeps preview read-only', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd: project, id } = yield* threadProject

      yield* Effect.gen(function* () {
        yield* Layer.build(ThreadStore.sqlite(database))

        const options = {
          port: 0,
          token: access,
          folders: previewProjectFolders,
          threadGroups: ThreadGroupStore.sqlite(database),
        }

        const live = yield* serveWorkspace({
          ...options,
          workspace: localWorkspace(database, yield* makeThreadAuthority),
          execution: ThreadExecution.readOnly,
        })

        const preview = yield* serveWorkspace({ ...options, workspace: previewWorkspace })
        const client = yield* workspaceClient(live.url)
        const passive = yield* workspaceClient(preview.url)
        const headers = { authorization: `Bearer ${Redacted.value(access)}` }

        const pull = yield* Stream.toPull(
          workspaceStream(live.url, (socket) => socket.WatchWorkspace(undefined, { headers })),
        )

        const summary = Effect.map(pull, ([frame]) => frame.threads[0])

        expect(yield* summary).toMatchObject({ id, project })

        const groups = makeCoordination(database)

        const create = {
          project,
          action: 'create',
          name: 'API',
          icon: 'package',
          threads: [id],
          expectedMemberships: [{ thread: id, group: null }],
        } as const

        const created = yield* client.EditThreadGroup(create)
        const group = created.groups[0]?.id ?? 'missing'

        expect(yield* summary).toMatchObject({
          id,
          group: { id: group, name: 'API', icon: 'package' },
        })

        expect(yield* groups.get(project)).toEqual({
          project,
          groups: [{ id: group, name: 'API', icon: 'package', threads: [id] }],
        })

        const rename = { project, group, action: 'rename', expectedName: 'API' } as const

        yield* client.EditThreadGroup({ ...rename, name: 'Client' })

        const renamed = { id: group, name: 'Client', icon: 'package' } as const

        expect((yield* summary)?.group).toEqual(renamed)
        expect((yield* client.GetThread({ id })).group).toEqual(renamed)

        expect(
          yield* Effect.flip(client.EditThreadGroup({ ...rename, name: 'Stale', icon: null })),
        ).toMatchObject({ reason: 'InvalidSettings' })

        expect((yield* groups.get(project)).groups).toEqual([{ ...renamed, threads: [id] }])

        const clear = { ...rename, expectedName: 'Client', icon: null }

        expect(
          yield* Effect.flip(client.EditThreadGroup({ ...clear, expectedIcon: null })),
        ).toMatchObject({ reason: 'InvalidSettings' })

        yield* client.EditThreadGroup({ ...clear, expectedIcon: 'package' })

        expect((yield* summary)?.group).toEqual({ id: group, name: 'Client' })
        expect((yield* client.GetThread({ id })).group).toEqual({ id: group, name: 'Client' })

        expect(yield* Effect.flip(passive.EditThreadGroup(create))).toMatchObject({
          reason: 'ReadOnly',
        })

        const ungroup = { project, group, action: 'ungroup', threads: [id] } as const

        expect(
          yield* Effect.flip(client.EditThreadGroup({ ...ungroup, name: 'API' })),
        ).toMatchObject({
          reason: 'InvalidSettings',
        })

        expect(yield* Effect.flip(client.EditThreadGroup(ungroup))).toMatchObject({
          reason: 'InvalidSettings',
        })

        expect((yield* groups.get(project)).groups).toEqual([
          { id: group, name: 'Client', threads: [id] },
        ])

        yield* client.EditThreadGroup({ ...ungroup, name: 'Client' })

        expect(yield* summary).not.toHaveProperty('group')

        const peer = ThreadId.make('peer')

        yield* Effect.sync(() => {
          using db = new Database(database)

          db.run(
            `INSERT INTO threads (id, cwd, project, system_prompt, model, thinking, speed, position)
            SELECT 'peer', cwd, project, system_prompt, model, thinking, speed, 1 FROM threads WHERE id = ?`,
            [id],
          )
        })

        const place = {
          project,
          expectedMemberships: [{ thread: id, group: null }],
          anchor: peer,
          side: 'Below',
        } as const

        const [placed] = yield* client.PlaceThreads(place)

        const moved = pull.pipe(
          Effect.map(([frame]) => frame.threads.find((row) => row.id === id)?.position),
          Effect.repeat({ until: (position) => position === placed?.position }),
        )

        expect(yield* moved).toBeLessThan(1)

        expect(yield* Effect.flip(passive.PlaceThreads(place))).toMatchObject({
          reason: 'ReadOnly',
        })

        expect(yield* groups.get(project)).toEqual({ project, groups: [] })
      }).pipe(Effect.scoped, Effect.provide(threadDatabaseWorkers(database)))
    }),
  ))
