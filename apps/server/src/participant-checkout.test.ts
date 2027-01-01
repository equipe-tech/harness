import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { Effect, Option, Stream } from 'effect'

import { scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { ownedCheckout } from './checkout-recovery.fixture.ts'
import { git } from './git-checkout.ts'
import { renameAutomaticBranch } from './rename-branch.ts'
import { reply, run, serve } from './scenario.test-utils.ts'
import { placement as worktreePlacement, restart } from './worktree-placement.fixture.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'

const key = ThreadId.make('0282768a-00d7-4394-a2b1-e946ab29dcaa')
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

  const { id: reviewer } = yield* add(id, key)

  return {
    ...scenario,
    reviewer,
    placement,
    add,
    load,
    remove: git(project, ['worktree', 'remove', cwd]),
  }
})

test('a participant added from an adopted worktree recovers its verified allocation without taking ownership', () =>
  run(
    Effect.gen(function* () {
      const { creation, execution, request, threads, project, reclaim, fs, root } =
        yield* worktreePlacement({
          provider: scriptedProvider([reply('Created.'), reply('Adopted.')]),
        })

      yield* fs.remove(root)

      yield* fs.makeDirectory(root)

      const owner = yield* creation.create({
        ...request,
        checkout: { _tag: 'NewWorktree', base: 'main' },
      })

      yield* Stream.runDrain(execution.follow({ id: owner, after: 0, resume: false }))

      const { cwd } = Option.getOrThrow(yield* threads.find(owner))
      const allocation = Option.getOrThrow(yield* threads.branches.find(cwd))

      const conversation = yield* creation.create({
        ...request,
        inputId: InputId.make('adopt'),
        checkout: { _tag: 'Worktree', path: cwd },
      })

      yield* Stream.runDrain(execution.follow({ id: conversation, after: 0, resume: false }))

      const id = yield* creation.addParticipant({
        ...settings,
        conversation,
        id: key,
        title: 'Reviewer',
      })

      const saved = { ...Option.getOrThrow(yield* threads.find(id)), id }

      yield* git(project, ['worktree', 'remove', cwd])

      expect((yield* reclaim.recovery.inspect(saved)).failure).toBe('WorktreeMissing')

      yield* reclaim.recovery.ensure(saved)

      expect(yield* git(cwd, ['branch', '--show-current'])).toBe(allocation.branch)
      expect(yield* threads.branches.sharesCheckout(id, allocation)).toBe(true)
      expect(yield* threads.branches.sharesCheckout(conversation, allocation)).toBe(false)
      expect(Option.getOrThrow(yield* threads.branches.find(cwd)).owner).toBe(owner)

      yield* git(cwd, ['switch', '-c', 'personal'])

      const switched = yield* creation.addParticipant({
        ...settings,
        conversation,
        id: ThreadId.make('0321bace-ceb8-41c6-abb2-56b29505ec02'),
        title: 'Other reviewer',
      })

      expect(yield* threads.branches.sharesCheckout(switched, allocation)).toBe(false)
    }),
  ))

test.each(['owner', 'shared participant'] as const)(
  'a participant added by the %s after a branch switch cannot restore the old branch',
  (source) =>
    run(
      Effect.gen(function* () {
        const scenario = yield* participantCheckout
        const { database, project, cwd, threads, recovery, load, remove, fs } = scenario
        const origins = { owner: scenario.id, 'shared participant': scenario.reviewer }
        const provider = scriptedProvider([])
        const execution = yield* serve(database, provider, scenario.directory)
        const reclaim = yield* WorktreeReclaim.pipe(Effect.provide(scenario.reclaim))
        const creation = yield* restart({ ...scenario, provider, execution, reclaim })
        const allocation = Option.getOrThrow(yield* threads.branches.find(cwd))

        yield* git(cwd, ['switch', '-c', 'personal'])

        const id = yield* creation.addParticipant({
          ...settings,
          conversation: origins[source],
          id: ThreadId.make('0321bace-ceb8-41c6-abb2-56b29505ec02'),
          title: 'Reviewer',
        })

        expect(yield* git(cwd, ['branch', '--show-current'])).toBe('personal')

        yield* remove

        const result = yield* recovery.ensure(yield* load(id)).pipe(Effect.result)

        expect(yield* git(project, ['worktree', 'list', '--porcelain'])).not.toContain(
          'branch refs/heads/fix/answer',
        )

        expect(result).toMatchObject({ _tag: 'Failure', failure: { reason: 'WorktreeConflict' } })
        expect(yield* fs.exists(cwd)).toBe(false)
        expect(yield* threads.branches.sharesCheckout(id, allocation)).toBe(false)
      }),
    ),
)

test('a participant recovers the original branch without owning it after the origin is deleted', () =>
  run(
    Effect.gen(function* () {
      const { threads, cwd, id, reviewer, recovery, load, remove, reclaim, head } =
        yield* participantCheckout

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
      const { threads, id, reviewer, add } = yield* participantCheckout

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
      const {
        threads,
        reviewer,
        placement,
        add,
        load,
        remove,
        recovery,
        fs,
        cwd,
        database,
        id,
        project,
      } = yield* participantCheckout

      const other = yield* threads.create({ ...settings, ...placement })

      const { id: nested } = yield* add(
        reviewer,
        ThreadId.make('0321bace-ceb8-41c6-abb2-56b29505ec02'),
      )

      const { id: unrelated } = yield* add(
        other,
        ThreadId.make('75cb4173-1793-432f-b65e-ee2649cf2d80'),
      )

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
