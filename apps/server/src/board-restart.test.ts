import { expect, test } from 'bun:test'

import { residentDatabaseWorkers, serverDatabase } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer } from 'effect'
import { Statement } from 'effect/sql'

import { appendEvents, run, startedInput, threadProject } from './scenario.test-utils.ts'
import { goal } from './team-board.fixture.ts'
import { makeThreadRequests } from './thread-requests.ts'

const unavailableJournal: Statement.Transformer = (statement, sql) =>
  Effect.succeed(
    statement.compile()[0].includes('workspace_change_cursor')
      ? sql`SELECT * FROM unavailable_journal`
      : statement,
  )

test('thread requests publish a workspace cursor before the first Board opens', () =>
  run(
    Effect.gen(function* () {
      const { database } = yield* threadProject

      yield* Effect.gen(function* () {
        const storage = yield* Effect.fromNullishOr(yield* serverDatabase(database))
        const authority = yield* makeThreadAuthority

        yield* makeThreadRequests(database, authority)

        expect((yield* storage.workspaceChanges())?.cursor).toMatchObject({
          epoch: expect.any(String),
          sequence: expect.any(Number),
        })

        expect(yield* storage.reader`SELECT count(*) FROM board_objectives`.values).toEqual([[0]])
      }).pipe(Effect.provide(residentDatabaseWorkers(database)))
    }),
  ))

test('formation and replay return committed receipts when journal inspection is unavailable', () =>
  run(
    Effect.gen(function* () {
      const { database, id: threadId } = yield* threadProject
      const runId = RunId.make('build')
      const inputId = InputId.make('user')
      const identity = { threadId, runId, toolCallId: ToolCallId.make('form') }

      yield* appendEvents(database, threadId, startedInput(inputId, runId))

      yield* Effect.gen(function* () {
        const storage = yield* Effect.fromNullishOr(yield* serverDatabase(database))
        const authority = yield* makeThreadAuthority
        const { board } = yield* makeThreadRequests(database, authority)
        const { cursor } = yield* Effect.fromNullishOr(yield* storage.workspaceChanges())

        const open = board
          .open(identity, goal, { threadId, inputId, audience: null })
          .pipe(
            Effect.provideService(Statement.CurrentTransformer, unavailableJournal),
            Effect.result,
          )

        const work = Effect.gen(function* () {
          const formed = yield* open
          const replay = yield* open

          expect(yield* storage.reader`SELECT count(*) FROM board_objectives`.values).toEqual([[1]])
          expect(formed).toMatchObject({ _tag: 'Success', success: { revision: 1 } })
          expect(replay).toEqual(formed)
          expect((yield* storage.workspaceChanges(cursor))?.cursor.epoch).toBe(cursor.epoch)
        })

        yield* authority.withOwnership(threadId, (owner) => owner.trackRun(work))
      }).pipe(Effect.provide(residentDatabaseWorkers(database)))
    }),
  ))

test('a fresh resident writer recovers the original objective and the same committed attempt', () =>
  run(
    Effect.gen(function* () {
      const { database, id: threadId } = yield* threadProject
      const runId = RunId.make('build')
      const inputId = InputId.make('user')

      yield* appendEvents(database, threadId, startedInput(inputId, runId))

      const call = (name: string) => ({ threadId, runId, toolCallId: ToolCallId.make(name) })

      const replay = Effect.gen(function* () {
        const authority = yield* makeThreadAuthority
        const { board } = yield* makeThreadRequests(database, authority)

        const { reader } = yield* Effect.fromNullishOr(yield* serverDatabase(database))

        const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

        const work = Effect.gen(function* () {
          const { objective } = yield* board.open(call('form'), goal, {
            threadId,
            inputId,
            audience: null,
          })

          expect(
            yield* reader`
            SELECT 1 FROM workspace_change_cursor
            WHERE schema_cookie = (SELECT schema_version FROM pragma_schema_version)
          `.values,
          ).toEqual([[1]])

          const created = yield* board.mutate(call('create'), {
            objective,
            revision: 1,
            action: { _tag: 'Create', title: 'Review', expected: 'Report', needs: [] },
          })

          const claim = yield* board.mutate(call('claim'), {
            objective,
            revision: 2,
            action: { _tag: 'Claim' },
          })

          const before = yield* store.readForRun(threadId)
          const snapshot = yield* board.read(call('inspect'), objective)

          expect(yield* store.readForRun(threadId)).toBe(before)

          return { created, claim, snapshot }
        })

        return yield* authority.withOwnership(threadId, (owner) => owner.trackRun(work))
      }).pipe(Effect.provide(residentDatabaseWorkers(database)), Effect.scoped)

      const first = yield* replay
      const restored = yield* replay

      expect(restored).toEqual(first)

      expect(restored.snapshot).toMatchObject({
        revision: 3,
        origin: threadId,
        ready: [],
        tasks: [
          {
            id: first.created.task,
            state: { _tag: 'Claimed', member: threadId, run: runId, attempt: first.claim.attempt },
          },
        ],
      })
    }),
  ))
