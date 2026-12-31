import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { InputId, RoomId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { RunObserver } from '@harness/thread-runtime/run-observation'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import {
  harnessRuntimeLayer,
  ThreadCatalog,
  threadCatalogLayer,
  workToolServices,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Option, Stream } from 'effect'

import {
  exec,
  responseEnded,
  scriptedProvider,
  stop,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { seedRoom } from '../../../packages/thread-runtime/src/room-logs.fixture.ts'
import { run, threadProject } from './scenario.test-utils.ts'
import { ThreadDeletion, threadDeletionLayer } from './thread-deletion.ts'
import { ThreadExecution } from './thread-execution.ts'
import { worktreeReclaimLayer } from './worktree-reclaim.ts'

const settings = { model: 'stub', thinking: 'low', speed: 'standard', systemPrompt: '' } as const

const deletionFor = (
  database: string,
  authority: ThreadAuthority,
  execution = ThreadExecution.readOnly,
) =>
  Layer.build(
    threadDeletionLayer(authority).pipe(
      Layer.provide([execution, worktreeReclaimLayer()]),
      Layer.provide(threadCatalogLayer(database)),
    ),
  ).pipe(Effect.map(Context.get(ThreadDeletion)))

const outputPath = (content: unknown) => {
  const path = typeof content === 'string' && /Full output: ([^\n]+)\]$/.exec(content)?.[1]

  if (!path) {
    throw new Error('Expected a spill file')
  }

  return path
}

const render = (database: string, threadId: ThreadId) =>
  Effect.flatMap(ToolOutputSpill, (output) =>
    output.render(
      { threadId, runId: RunId.make('run'), toolCallId: ToolCallId.make('observe') },
      { prefix: '', body: 'private', maxTokens: 0, truncated: false },
    ),
  ).pipe(Effect.provide(ToolOutputSpill.forDatabase(database)))

const spillCell = (database: string, cwd: string, id: ThreadId) =>
  Effect.gen(function* () {
    const provider = scriptedProvider([
      () =>
        Stream.make(
          exec('observe', '// @exec: {"max_output_tokens":0}\n"private"'),
          responseEnded('ToolUse'),
        ),
      stop,
    ])

    const runtime = harnessRuntimeLayer(database, cwd, settings).pipe(
      Layer.provide([provider.layer, workToolServices(database), RunObserver.silent]),
    )

    yield* AgentLoop.use((loop) =>
      loop.submit(id, 'Run', 'Interrupt').pipe(Effect.andThen(loop.run(id))),
    ).pipe(Effect.provide(runtime), Effect.scoped)

    const result = provider.requestAt(1).messages.findLast((item) => item._tag === 'ToolResult')

    return outputPath(result?.outcome._tag === 'Completed' && result.outcome.content)
  })

test('deletes released coordinator and worker spills under both locks without touching other threads or databases', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd, directory, fs, id } = yield* threadProject
      const catalog = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)
      const worker = ThreadId.make('../worker')
      const other = yield* catalog.create({ cwd, ...settings })
      const sibling = join(directory, 'other.sqlite')

      yield* catalog.prepareWorker(worker, id)

      yield* ThreadCatalog.use((threads) =>
        threads.create({ cwd, ...settings, startId: worker }),
      ).pipe(Effect.provide(threadCatalogLayer(sibling)))

      const alias = join(directory, 'alias.sqlite')

      yield* fs.symlink(database, alias)

      const coordinatorPath = yield* spillCell(database, cwd, id)
      const workerPath = outputPath(yield* render(alias, worker))
      const unrelated = outputPath(yield* render(database, other))
      const foreign = outputPath(yield* render(sibling, worker))
      const authority = yield* makeThreadAuthority
      const deletion = yield* deletionFor(database, authority)
      const impact = yield* deletion.impact(id)
      const remove = deletion.remove(id, impact)

      expect((yield* authority.withOwnership(worker, () => Effect.flip(remove))).reason).toBe(
        'Busy',
      )

      expect(yield* fs.readFileString(coordinatorPath)).toBe('Script completed.\nprivate')
      expect(yield* fs.readFileString(workerPath)).toBe('private')
      expect((yield* fs.lstat(workerPath)).mode & 0o777).toBe(0o600)
      expect((yield* fs.lstat(dirname(workerPath))).mode & 0o777).toBe(0o700)

      yield* fs.symlink(dirname(foreign), join(dirname(workerPath), 'link'))

      expect(yield* remove).toEqual({ _tag: 'None' })
      expect(yield* fs.exists(dirname(coordinatorPath))).toBe(false)
      expect(yield* fs.exists(dirname(workerPath))).toBe(false)
      expect(yield* fs.readFileString(unrelated)).toBe('private')
      expect(yield* fs.readFileString(foreign)).toBe('private')
    }),
  ))

test('refuses a redirected spill directory and retains the deletion for retry after partial cleanup', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd, directory, fs, id } = yield* threadProject
      const catalog = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)
      const worker = ThreadId.make('worker')

      yield* catalog.prepareWorker(worker, id)

      const first = yield* spillCell(database, cwd, id)
      const second = outputPath(yield* render(database, worker))
      const saved = join(directory, 'saved')
      const target = join(directory, 'target')
      const deletion = yield* deletionFor(database, yield* makeThreadAuthority)
      const impact = yield* deletion.impact(id)

      yield* fs.makeDirectory(target, { mode: 0o700 })

      yield* fs.rename(dirname(second), saved)

      yield* fs.symlink(target, dirname(second))

      expect(yield* render(database, worker)).toContain('Could not save')
      expect((yield* Effect.flip(deletion.remove(id, impact))).reason).toBe('Unavailable')
      expect(yield* fs.readDirectory(target)).toEqual([])
      expect(yield* fs.exists(first)).toBe(false)
      expect(yield* deletion.impact(id)).toEqual(impact)

      yield* fs.remove(dirname(second))

      yield* fs.rename(saved, dirname(second))

      const reopened = yield* deletionFor(database, yield* makeThreadAuthority)

      expect(yield* reopened.remove(id, impact)).toEqual({ _tag: 'None' })
      expect(yield* fs.exists(second)).toBe(false)
      expect(yield* catalog.find(worker)).toEqual(Option.none())
    }),
  ))

test('deleting the last thread names the room and rejects older clients and stale counts', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd, id } = yield* threadProject

      yield* Layer.build(ThreadStore.sqlite(database))

      const deletion = yield* deletionFor(database, yield* makeThreadAuthority)
      using db = new Database(database)
      const post = seedRoom(db, cwd, [id], 2)
      const impact = yield* deletion.impact(id)
      const { room, ...legacy } = impact
      const changed = { _tag: 'WorkspaceError', reason: 'DeletionChanged' }

      expect(room).toEqual({ id: RoomId.make('room-api'), name: 'API', posts: 2 })
      expect(yield* Effect.flip(deletion.remove(id, legacy))).toMatchObject(changed)
      expect(yield* deletion.impact(id)).toEqual(impact)

      db.run("UPDATE rooms SET id = 'new' WHERE id = 'room-api'")

      db.run("UPDATE room_posts SET room = 'new' WHERE room = 'room-api'")

      const replacement = yield* deletion.impact(id)

      expect(replacement.revision).not.toBe(impact.revision)
      expect(yield* Effect.flip(deletion.remove(id, impact))).toMatchObject(changed)

      db.run("UPDATE rooms SET id = 'room-api' WHERE id = 'new'")

      db.run("UPDATE room_posts SET room = 'room-api' WHERE room = 'new'")

      post(3)

      expect(yield* Effect.flip(deletion.remove(id, impact))).toMatchObject(changed)

      const current = yield* deletion.impact(id)

      expect(current.revision).not.toBe(impact.revision)
      expect(current.room).toEqual({ id: RoomId.make('room-api'), name: 'API', posts: 3 })
      expect(db.query('SELECT thread_id FROM room_members').all()).toEqual([{ thread_id: id }])
      expect(yield* deletion.remove(id, current)).toEqual({ _tag: 'None' })
      expect(db.query('SELECT id FROM threads').all()).toEqual([])
      expect(db.query('SELECT id FROM rooms').all()).toEqual([])
      expect(db.query('SELECT id FROM room_posts').all()).toEqual([])
    }),
  ))

test('an empty room or a remaining archived coordinator does not change the deletion impact', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd, id } = yield* threadProject
      const catalog = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)

      yield* Layer.build(ThreadStore.sqlite(database))

      const deletion = yield* deletionFor(database, yield* makeThreadAuthority)
      const impact = yield* deletion.impact(id)
      using db = new Database(database)
      const post = seedRoom(db, cwd, [id], 0)

      expect(yield* deletion.impact(id)).toEqual(impact)

      const sibling = yield* catalog.create({ cwd, ...settings, group: 'api' })

      yield* catalog.archives.archive(sibling, 1)

      post(1)

      expect(yield* deletion.impact(id)).toEqual(impact)

      yield* deletion.remove(id, impact)

      const last = yield* deletion.impact(sibling)

      expect(last.room).toEqual({ id: RoomId.make('room-api'), name: 'API', posts: 1 })
    }),
  ))

test('removes task worktrees only after the deletion is committed', () =>
  run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const catalog = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)
      const released: Array<boolean> = []

      const readOnly = Context.get(yield* Layer.build(ThreadExecution.readOnly), ThreadExecution)

      const deletion = yield* deletionFor(
        database,
        yield* makeThreadAuthority,
        Layer.succeed(ThreadExecution, {
          ...readOnly,
          releaseTaskWorktrees: (coordinator) =>
            catalog.find(coordinator).pipe(
              Effect.flatMap((found) =>
                Effect.sync(() => {
                  released.push(Option.isSome(found))
                }),
              ),
              Effect.orDie,
            ),
        }),
      )

      const append = (events: ReadonlyArray<ThreadEventData>) =>
        Effect.flatMap(ThreadStore, (store) => store.appendBatch(id, events)).pipe(
          Effect.provide(ThreadStore.sqlite(database)),
        )

      const runId = RunId.make('open-run')
      const inputId = InputId.make('input')

      yield* append([
        {
          _tag: 'InputQueued',
          inputId,
          text: 'Run.',
          delivery: 'Interrupt',
          attachments: [],
          mentions: [],
        },
        { _tag: 'InputAccepted', runId, inputId },
        { _tag: 'RunPaused', runId, reason: 'ProviderFailed', message: 'Failed.' },
      ])

      const refused = yield* deletion.impact(id)

      expect((yield* Effect.flip(deletion.remove(id, refused))).reason).toBe('OpenRun')
      expect(released).toEqual([])

      yield* append([{ _tag: 'RunCancelled', runId }])

      yield* deletion.remove(id, yield* deletion.impact(id))

      expect(released).toEqual([false])
    }),
  ))
