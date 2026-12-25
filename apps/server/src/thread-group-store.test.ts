import { expect, test } from 'bun:test'

import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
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
        expect(yield* groups.get(project)).toEqual({ project, groups: [] })
      }).pipe(Effect.scoped, Effect.provide(threadDatabaseWorkers(database)))
    }),
  ))
