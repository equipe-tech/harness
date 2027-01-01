import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Layer, Option } from 'effect'

import { appendEvents, run, startedInput } from './scenario.test-utils.ts'
import { directedBoard, goal } from './team-board.fixture.ts'
import { ThreadDeletion, threadDeletionLayer } from './thread-deletion.ts'
import { ThreadExecution } from './thread-execution.ts'
import { worktreeReclaimLayer } from './worktree-reclaim.ts'

const side = ThreadId.make('side')
const answer = RunId.make('answer')

const setup = Effect.gen(function* () {
  const team = yield* directedBoard

  const { asSource, source, board, plan, direction, database, policy, group, project, target } =
    team

  const { execution, authority, catalog } = yield* team.server()

  yield* asSource(board.open(plan('open'), goal, direction))

  yield* catalog.sideChats.create({
    id: side,
    parent: target,
    through: 0,
    access: 'ReadOnly',
    settings: { model: 'stub', thinking: 'low', speed: 'standard' },
    account: null,
  })

  yield* appendEvents(database, side, startedInput(InputId.make('ask'), answer))

  const leave = policy.group({ action: 'remove', project, group, threads: [source] })

  const remove = (
    runtime: ThreadExecution['Service'],
    threads: ThreadCatalog['Service'] = catalog,
  ) =>
    Effect.flatMap(ThreadDeletion, (deletion) =>
      deletion.impact(target).pipe(Effect.flatMap((impact) => deletion.remove(target, impact))),
    ).pipe(
      Effect.provide(
        threadDeletionLayer(authority).pipe(
          Layer.provide([Layer.succeed(ThreadExecution, runtime), worktreeReclaimLayer()]),
          Layer.provide(Layer.succeed(ThreadCatalog, threads)),
        ),
      ),
    )

  return { ...team, execution, catalog, leave, remove }
})

test('rechecks the last Board holder after the deletion preview before stopping a side chat', () =>
  run(
    Effect.gen(function* () {
      const { execution, catalog, leave, remove } = yield* setup
      const { deletions } = catalog

      const refusal = yield* Effect.flip(
        remove(execution, {
          ...catalog,
          deletions: {
            ...deletions,
            ensureInheritorsIdle: (id) =>
              deletions.ensureInheritorsIdle(id).pipe(Effect.tap(leave.pipe(Effect.orDie))),
          },
        }),
      )

      expect(yield* catalog.openRun(side)).toBe(answer)
      expect(refusal.reason).toBe('InvalidSettings')
    }),
  ))

test('keeps another Board holder through a side chat stop and the deletion commit', () =>
  run(
    Effect.gen(function* () {
      const { execution, catalog, leave, remove, source, target, sql } = yield* setup

      const result = yield* Effect.result(
        remove({
          ...execution,
          stop: (id) => Effect.andThen(Effect.result(leave), execution.stop(id)),
        }),
      )

      expect(yield* sql`SELECT thread_id FROM room_members`.values).toEqual([[source]])
      expect(result).toMatchObject({ _tag: 'Success' })
      expect(yield* catalog.find(target)).toEqual(Option.none())
    }),
  ))

test('holds membership through paused-run release and clears the reservation on failure', () =>
  run(
    Effect.gen(function* () {
      const { database, execution, catalog, leave, remove, source, sql } = yield* setup

      yield* catalog.sideChats.openAsThread(side)

      yield* appendEvents(database, side, [
        { _tag: 'RunPaused', runId: answer, reason: 'RateLimited', message: 'Paused' },
      ])

      const attempts: Array<string> = []

      const refusal = yield* Effect.flip(
        remove({
          ...execution,
          releasePausedRun: () =>
            Effect.result(leave).pipe(
              Effect.flatMap((result) => Effect.sync(() => attempts.push(result._tag))),
              Effect.asVoid,
            ),
          summarizeInheritance: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
        }),
      )

      expect(attempts).toEqual(['Failure'])
      expect(refusal.reason).toBe('Unavailable')

      yield* leave

      expect(yield* sql`SELECT thread_id FROM room_members WHERE thread_id = ${source}`).toEqual([])
    }),
  ))
