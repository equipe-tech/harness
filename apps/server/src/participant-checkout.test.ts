import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Effect, Option } from 'effect'

import { ownedCheckout } from './checkout-recovery.fixture.ts'
import { git } from './git-checkout.ts'
import { renameAutomaticBranch } from './rename-branch.ts'
import { run } from './scenario.test-utils.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'

const reviewer = ThreadId.make('0282768a-00d7-4394-a2b1-e946ab29dcaa')
const settings = { model: 'stub', thinking: 'low', speed: 'standard' }

const participantCheckout = Effect.gen(function* () {
  const scenario = yield* ownedCheckout
  const { threads, cwd, project, id, recovery } = scenario
  const placement = { cwd, project, systemPrompt: '' }

  const add = (conversation: ThreadId, participant: ThreadId) =>
    threads.participants.place(
      { ...settings, conversation, id: participant, title: 'Reviewer' },
      placement,
    )

  const load = (key: ThreadId) =>
    threads.find(key).pipe(
      Effect.flatMap(Effect.fromOption),
      Effect.map((saved) => ({ ...saved, id: key })),
    )

  yield* recovery.ensure(yield* load(id))

  yield* add(id, reviewer)

  return { ...scenario, placement, add, load, remove: git(project, ['worktree', 'remove', cwd]) }
})

test('a participant recovers the original branch without owning it after the origin is deleted', () =>
  run(
    Effect.gen(function* () {
      const { threads, cwd, id, recovery, load, remove, reclaim, head } = yield* participantCheckout

      yield* remove

      const live = yield* recovery.inspect(yield* load(reviewer))

      yield* threads.deletions.remove(id, yield* threads.deletions.snapshot(id), null)

      expect(yield* threads.find(id)).toEqual(Option.none())

      const survivor = yield* load(reviewer)
      const afterDeletion = yield* recovery.inspect(survivor)

      expect([live.failure, afterDeletion.failure]).toEqual(['WorktreeMissing', 'WorktreeMissing'])

      yield* recovery.ensure(survivor)

      const worktrees = yield* WorktreeReclaim.pipe(Effect.provide(reclaim))

      const rename = renameAutomaticBranch(
        threads,
        worktrees,
        { _tag: 'Coordinator', path: cwd, owner: reviewer },
        'fix/claimed',
      )

      expect((yield* Effect.flip(rename))._tag).toBe('ToolFailure')
      expect(Option.getOrThrow(yield* threads.branches.find(cwd)).owner).toBe(id)
      expect(yield* git(cwd, ['symbolic-ref', 'HEAD'])).toBe('refs/heads/fix/answer')
      expect(yield* git(cwd, ['rev-parse', 'HEAD'])).toBe(head)
    }),
  ))

test('a new participant cannot reuse the deleted branch owner’s ID', () =>
  run(
    Effect.gen(function* () {
      const { threads, id, add } = yield* participantCheckout

      yield* threads.deletions.remove(id, yield* threads.deletions.snapshot(id), null)

      expect(yield* add(reviewer, id).pipe(Effect.result)).toMatchObject({
        _tag: 'Failure',
        failure: { cause: { reason: 'InvalidInput' } },
      })

      expect(yield* threads.find(id)).toEqual(Option.none())
    }),
  ))

test('recovery follows the original allocation, not an unrelated thread or link at the same path', () =>
  run(
    Effect.gen(function* () {
      const { threads, placement, add, load, remove, recovery, fs, cwd, database, id, project } =
        yield* participantCheckout

      const nested = ThreadId.make('0321bace-ceb8-41c6-abb2-56b29505ec02')
      const other = yield* threads.create({ ...settings, ...placement })
      const unrelated = ThreadId.make('75cb4173-1793-432f-b65e-ee2649cf2d80')

      yield* add(reviewer, nested)

      yield* add(other, unrelated)

      yield* remove

      for (const key of [other, unrelated]) {
        expect((yield* recovery.inspect(yield* load(key))).failure).toBe('WorktreeConflict')
      }

      const participant = yield* load(nested)

      expect((yield* recovery.inspect(participant)).failure).toBe('WorktreeMissing')

      using db = new Database(database)

      db.run("UPDATE threads SET project = '/other' WHERE id = ?", [id])

      expect((yield* recovery.inspect(participant)).failure).toBe('WorktreeConflict')

      db.run('UPDATE threads SET project = ? WHERE id = ?', [project, id])

      db.run('UPDATE automatic_branches SET owner = ? WHERE path = ?', [other, cwd])

      expect((yield* recovery.inspect(participant)).failure).toBe('WorktreeConflict')

      db.run("UPDATE automatic_branches SET owner = ?, token = 'replacement' WHERE path = ?", [
        id,
        cwd,
      ])

      expect((yield* Effect.flip(recovery.ensure(participant))).reason).toBe('WorktreeConflict')
      expect(yield* fs.exists(cwd)).toBe(false)
    }),
  ))
