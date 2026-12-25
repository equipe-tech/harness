import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { makeThreadLifecycle } from '@harness/thread-runtime/thread-lifecycle'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Logger, Queue, Redacted, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { access, workspaceClient } from './attachments.fixture.ts'
import { makeCompletionPolicies } from './completion-policy.ts'
import { previewProjectFolders, previewWorkspace } from './preview-workspace.ts'
import { makePullRequestStore } from './pull-request-store.ts'
import { PullRequests } from './pull-requests.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { serveWorkspace } from './server.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { ThreadExecution } from './thread-execution.ts'
import { ThreadLifecycleStore } from './thread-lifecycle.ts'
import { workspaceStream } from './workspace-rpc.fixture.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

test('publishes confirmed lifecycle changes and denies preview writes even if the live layer is supplied', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const authority = yield* makeThreadAuthority

      yield* Effect.gen(function* () {
        yield* Layer.build(ThreadStore.sqlite(database))

        yield* makePullRequestStore(database)

        const options = {
          port: 0,
          token: access,
          folders: previewProjectFolders,
          lifecycle: ThreadLifecycleStore.layer(database, authority),
        }

        const live = yield* serveWorkspace({
          ...options,
          workspace: localWorkspace(database, authority),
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

        expect(yield* summary).toMatchObject({ id, lifecycleSequence: 0 })

        const complete = { id, sequence: 0, revision: null, change: { _tag: 'Complete' } } as const

        expect(yield* Effect.flip(passive.ChangeThreadLifecycle(complete))).toMatchObject({
          reason: 'ReadOnly',
        })

        const { revision } = yield* client.ChangeThreadLifecycle(complete)

        expect((yield* summary)?.lifecycle).toMatchObject({
          state: 'Completed',
          reason: 'Manual',
          revision,
        })

        expect(yield* Effect.flip(client.ChangeThreadLifecycle(complete))).toMatchObject({
          reason: 'Busy',
        })

        yield* client.ChangeThreadLifecycle({ ...complete, revision, change: { _tag: 'Reopen' } })

        expect((yield* summary)?.lifecycle?.state).toBe('Active')

        const change = { field: 'inactivityDays', value: 14 } as const
        const rules = { inactivityDays: null, merged: false, coordination: true }

        expect(yield* client.GetThreadRules()).toEqual(rules)

        expect(yield* Effect.flip(passive.UpdateThreadRule({ change }))).toMatchObject({
          reason: 'ReadOnly',
        })

        expect(yield* client.UpdateThreadRule({ change })).toEqual({ ...rules, inactivityDays: 14 })
      }).pipe(Effect.scoped, Effect.provide(threadDatabaseWorkers(database)))
    }),
  ))

test('the server wakes an overdue snooze after restart and publishes another deadline without an open browser', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const authority = yield* makeThreadAuthority

      yield* Layer.build(ThreadStore.sqlite(database))

      const reader = yield* WorkspaceReader.pipe(
        Effect.provide(localWorkspace(database, authority)),
      )

      const changes = makeThreadChanges()
      const execution = yield* ThreadExecution.pipe(Effect.provide(ThreadExecution.readOnly))

      const request = {
        id,
        sequence: 0,
        revision: null,
        change: { _tag: 'Snooze', until: 100, wakeOnResult: false },
      } as const

      yield* Effect.gen(function* () {
        yield* makeThreadLifecycle(database, authority).change(request)

        yield* TestClock.setTime(150)

        const inbox = yield* changes.subscribe(id)

        const context = yield* Layer.build(
          ThreadLifecycleStore.layer(database, authority).pipe(
            Layer.provide([
              Layer.succeed(ThreadExecution, { ...execution, changes }),
              PullRequests.readOnly(),
            ]),
          ),
        )

        const lifecycle = Context.get(context, ThreadLifecycleStore)

        yield* inbox.take

        const awake = yield* reader.GetThread({ id })

        expect(awake.lifecycle).toMatchObject({ state: 'Active', at: 150 })

        const snoozed = yield* lifecycle.change({
          ...request,
          revision: awake.lifecycle?.revision ?? null,
          change: { ...request.change, until: 300 },
        })

        yield* inbox.take

        yield* TestClock.setTime(299)

        expect((yield* reader.GetThread({ id })).lifecycle).toEqual(snoozed)

        yield* TestClock.setTime(300)

        yield* inbox.take

        expect(yield* reader.GetThread({ id })).toMatchObject({
          sequence: 0,
          lifecycle: { state: 'Active', at: 300 },
        })
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))
    }),
  ))

test('names each failed maintenance job once with its database cause and recovers on a later pass', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const authority = yield* makeThreadAuthority

      yield* Layer.build(ThreadStore.sqlite(database))

      yield* makePullRequestStore(database)

      yield* makeThreadLifecycle(database, authority).change({
        id,
        sequence: 0,
        revision: null,
        change: { _tag: 'Snooze', until: 100, wakeOnResult: false },
      })

      const changes = makeThreadChanges()
      const execution = yield* ThreadExecution.pipe(Effect.provide(ThreadExecution.readOnly))
      const logs = yield* Queue.unbounded<string>()
      const logger = Logger.map(Logger.formatJson, (line) => Queue.offerUnsafe(logs, line))

      const service = Layer.succeed(ThreadExecution, { ...execution, changes })

      yield* makeCompletionPolicies(
        database,
        authority,
        execution,
        yield* PullRequests.pipe(Effect.provide(PullRequests.readOnly())),
      ).update({ field: 'inactivityDays', value: 1 })

      using db = new Database(database)

      db.run('ALTER TABLE threads RENAME COLUMN read_only TO hidden')

      yield* TestClock.setTime(150)

      const inbox = yield* changes.subscribe(id)

      yield* Layer.build(
        ThreadLifecycleStore.layer(database, authority).pipe(
          Layer.provide([service, PullRequests.readOnly()]),
        ),
      ).pipe(Effect.provide(Logger.layer([logger])))

      const lines = yield* Effect.replicateEffect(Queue.take(logs), 3)

      const jobs = lines.map((line) => /Deadlines|Interruptions|Completion/u.exec(line)?.[0])

      expect(new Set(jobs)).toEqual(new Set(['Completion', 'Deadlines', 'Interruptions']))
      expect(lines.every((line) => line.includes('no such column: t.read_only'))).toBe(true)

      db.run('ALTER TABLE threads RENAME COLUMN hidden TO read_only')

      yield* TestClock.adjust('30 seconds')

      yield* inbox.take

      expect(yield* Queue.size(logs)).toBe(0)
    }).pipe(Effect.provide(TestClock.layer())),
  ))
