import { expect, test } from 'bun:test'

import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { Effect, Layer, Redacted, Stream } from 'effect'

import { access, workspaceClient } from './attachments.fixture.ts'
import { CoordinationStore } from './coordination-settings.ts'
import { previewProjectFolders, previewWorkspace } from './preview-workspace.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { serveWorkspace } from './server.ts'
import { ThreadExecution } from './thread-execution.ts'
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
          coordination: CoordinationStore.sqlite(database),
        }

        const live = yield* serveWorkspace({
          ...options,
          workspace: localWorkspace(database),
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

        const enable = {
          project,
          change: { _tag: 'Grant', field: 'enabled', checked: true },
        } as const

        const policy = {
          project,
          enabled: true,
          manage: true,
          results: false,
          recipients: [id],
          starts: [],
        }

        const create = {
          project,
          action: 'create',
          name: 'API',
          icon: 'package',
          threads: [id],
          expectedMemberships: [{ thread: id, group: null }],
        } as const

        yield* client.SetCoordination(enable)

        yield* client.SetCoordination({
          project,
          change: { _tag: 'Grant', field: 'manage', checked: true },
        })

        yield* client.SetCoordination({
          project,
          change: { _tag: 'Recipient', thread: id, checked: true },
        })

        const created = yield* client.GroupThreads(create)
        const group = created.groups[0]?.id ?? 'missing'

        expect(yield* summary).toMatchObject({
          id,
          group: { id: group, name: 'API', icon: 'package' },
        })

        expect(yield* client.GetCoordination({ project })).toEqual({
          ...policy,
          groups: [{ id: group, name: 'API', icon: 'package', threads: [id] }],
        })

        const rename = { project, group, action: 'rename', expectedName: 'API' } as const

        yield* client.GroupThreads({ ...rename, name: 'Client' })

        const renamed = { id: group, name: 'Client', icon: 'package' } as const

        expect((yield* summary)?.group).toEqual(renamed)
        expect((yield* client.GetThread({ id })).group).toEqual(renamed)

        expect(
          yield* Effect.flip(client.GroupThreads({ ...rename, name: 'Stale', icon: null })),
        ).toMatchObject({ reason: 'InvalidSettings' })

        expect((yield* client.GetCoordination({ project })).groups).toEqual([
          { ...renamed, threads: [id] },
        ])

        const clear = { ...rename, expectedName: 'Client', icon: null }

        expect(
          yield* Effect.flip(client.GroupThreads({ ...clear, expectedIcon: null })),
        ).toMatchObject({ reason: 'InvalidSettings' })

        yield* client.GroupThreads({ ...clear, expectedIcon: 'package' })

        expect((yield* summary)?.group).toEqual({ id: group, name: 'Client' })
        expect((yield* client.GetThread({ id })).group).toEqual({ id: group, name: 'Client' })

        expect(yield* passive.GetCoordination({ project })).toMatchObject({
          enabled: false,
          recipients: [],
          groups: [],
        })

        expect(yield* Effect.flip(passive.SetCoordination(enable))).toMatchObject({
          reason: 'ReadOnly',
        })

        expect(yield* Effect.flip(passive.GroupThreads(create))).toMatchObject({
          reason: 'ReadOnly',
        })

        const ungroup = { project, group, action: 'ungroup', threads: [id] } as const

        expect(yield* Effect.flip(client.GroupThreads({ ...ungroup, name: 'API' }))).toMatchObject({
          reason: 'InvalidSettings',
        })

        expect(yield* Effect.flip(client.GroupThreads(ungroup))).toMatchObject({
          reason: 'InvalidSettings',
        })

        expect((yield* client.GetCoordination({ project })).groups).toEqual([
          { id: group, name: 'Client', threads: [id] },
        ])

        yield* client.GroupThreads({ ...ungroup, name: 'Client' })

        expect(yield* summary).not.toHaveProperty('group')
        expect(yield* client.GetCoordination({ project })).toEqual({ ...policy, groups: [] })
      }).pipe(Effect.scoped, Effect.provide(threadDatabaseWorkers(database)))
    }),
  ))
