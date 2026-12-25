import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { InputId } from '@harness/contracts/ids'
import { makeThreadLifecycle } from '@harness/thread-runtime/thread-lifecycle'
import { Effect, FileSystem } from 'effect'
import { TestClock } from 'effect/testing'

import { fixture, queued, runId } from './completion-policy.fixture.ts'
import { makeCompletionPolicies } from './completion-policy.ts'
import { git } from './git-checkout.ts'
import { PullRequestHostFailure } from './github-pull-requests.ts'
import { makePullRequestStore } from './pull-request-store.ts'
import {
  commit,
  follow,
  pullRequest,
  push,
  scenario,
  start,
  worktree,
} from './pull-request.fixture.ts'

const age = { field: 'inactivityDays', value: 1 } as const
const merged = { field: 'merged', value: true } as const

test('saves one rule at a time, keeps the saved global rules and ignores old project rules', () =>
  scenario(
    Effect.gen(function* () {
      const { database, project, finished, open, saved, reopen } = yield* fixture
      const id = yield* finished()
      const { policies } = yield* open(id)
      const off = { inactivityDays: null, merged: false, coordination: true }

      expect(yield* policies.get).toEqual(off)
      expect(yield* policies.sweep()).toEqual([])

      using db = new Database(database)

      const save = (name: string, inactivityDays: number | null) =>
        db.run('INSERT INTO workspace_settings (name, value) VALUES (?, ?)', [
          name,
          JSON.stringify({
            revision: crypto.randomUUID(),
            policy: { inactivityDays, merged: false, suggestClosed: true },
          }),
        ])

      save('completion:', 14)

      save('completion:' + project, null)

      expect(yield* policies.get).toEqual({ ...off, inactivityDays: 14 })

      expect(yield* policies.update({ field: 'coordination', value: false })).toEqual({
        inactivityDays: 14,
        merged: false,
        coordination: false,
      })

      expect(yield* policies.update(age)).toEqual({
        inactivityDays: 1,
        merged: false,
        coordination: false,
      })

      expect(yield* policies.sweep()).toEqual([id])

      expect(saved(id)).toMatchObject({
        lifecycle: { state: 'Completed', reason: 'Inactivity' },
        read_sequence: 3,
      })

      yield* reopen(id)

      expect(yield* policies.sweep()).toEqual([])
    }),
  ))

test('protects pinned, opted-out, unseen, queued and unavailable threads independently', () =>
  scenario(
    Effect.gen(function* () {
      const { database, authority, project, catalog, store, finished, open } = yield* fixture
      const pinned = yield* finished()
      const optedOut = yield* finished()
      const unseen = yield* finished()
      const pending = yield* finished()
      const failed = yield* finished()
      const id = yield* finished()

      yield* catalog.organization.pin(pinned, 200)

      yield* makeThreadLifecycle(database, authority).change({
        id: optedOut,
        sequence: 3,
        revision: null,
        change: { _tag: 'Automatic', never: true },
      })

      yield* catalog.organization.markUnread(unseen)

      yield* store.append(pending, { ...queued, inputId: InputId.make('waiting') })

      yield* store.append(failed, {
        _tag: 'RunEnded',
        runId,
        failure: { reason: 'UsageLimitReached', message: 'Limit' },
      })

      yield* catalog.markRead(failed, 4)

      yield* finished(join(project, 'missing'))

      const { policies } = yield* open(id)

      yield* policies.update(age)

      expect(yield* policies.sweep()).toEqual([id])
    }),
  ))

test('protects untracked files even when hidden by Git configuration and waits for local commits to be pushed', () =>
  scenario(
    Effect.gen(function* () {
      const { project, finished, open } = yield* fixture
      const id = yield* finished()
      const { policies, service } = yield* open(id)

      yield* policies.update(age)

      yield* git(project, ['config', 'status.showUntrackedFiles', 'no'])

      yield* (yield* FileSystem.FileSystem).writeFileString(join(project, 'untracked'), 'untracked')

      expect(yield* policies.sweep()).toEqual([])

      yield* git(project, ['add', 'untracked'])

      yield* commit(project, 'local')

      yield* service.refresh(id)

      expect(yield* policies.sweep()).toEqual([])

      yield* push(project, 'main')

      yield* service.refresh(id)

      expect(yield* policies.sweep()).toEqual([id])
    }),
  ))

test('does not treat an expired rate limit as evidence that a branch has no open pull request', () =>
  scenario(
    Effect.gen(function* () {
      const { project, finished, open, github } = yield* fixture
      const cwd = yield* worktree(project, 'feat/unknown')

      yield* push(cwd, 'feat/unknown')

      const id = yield* finished(cwd)
      const { service, policies } = yield* open(id)

      yield* policies.update(age)

      github.behavior.observing = Effect.fail(
        new PullRequestHostFailure({ hold: { reason: 'RateLimited', until: 86_400_201 } }),
      )

      expect(yield* Effect.flip(service.refresh(id))).toMatchObject({ reason: 'Unavailable' })

      yield* TestClock.adjust(2)

      expect(yield* policies.sweep()).toEqual([])

      github.behavior.observing = Effect.void

      yield* service.refresh(id)

      expect(yield* policies.sweep()).toEqual([id])
    }),
  ))

test('requires an explicit merge after user activity, never updatedAt, and consumes it on reopen', () =>
  scenario(
    Effect.gen(function* () {
      const { project, finished, open, github, saved, reopen } = yield* fixture
      const cwd = yield* worktree(project, 'feat/test')
      const head = yield* commit(cwd, 'work')

      yield* push(cwd, 'feat/test')

      const id = yield* finished(cwd)

      const target = pullRequest(1, 'feat/test', head, {
        state: 'Merged',
        mergedAt: 150,
        observedAt: 500,
        updatedAt: 400,
      })

      github.world.set(1, target)

      const { policies, service } = yield* open(id)

      yield* policies.update(merged)

      expect(yield* policies.sweep()).toEqual([])

      github.world.set(1, { ...target, mergedAt: 100 })

      yield* service.link({ id, target })

      expect(yield* policies.sweep()).toEqual([])

      github.world.set(1, target)

      yield* service.refresh(id)

      yield* git(cwd, ['update-ref', '-d', 'refs/remotes/origin/feat/test'])

      yield* commit(cwd, 'after the merge')

      yield* service.refresh(id)

      expect(yield* policies.sweep()).toEqual([])

      yield* git(cwd, ['update-ref', 'refs/heads/feat/test', head])

      yield* service.refresh(id)

      const requests = [...github.queries]

      expect(yield* policies.sweep()).toEqual([id])
      expect(saved(id).lifecycle?.reason).toBe('Merged')

      yield* reopen(id)

      expect(yield* policies.sweep()).toEqual([])
      expect(github.queries).toEqual(requests)
    }),
  ))

test('holds threads with open, closed or unknown pull requests', () =>
  scenario(
    Effect.gen(function* () {
      const { project, finished, open, github, database } = yield* fixture
      const id = yield* finished()
      const head = yield* git(project, ['rev-parse', 'HEAD'])
      const target = pullRequest(3, 'change', head)
      const { policies, service } = yield* open(id)

      yield* policies.update(age)

      github.world.set(3, target)

      yield* service.link({ id, target })

      expect(yield* policies.sweep()).toEqual([])

      github.world.set(3, { ...target, state: 'Closed' })

      yield* service.refresh(id)

      expect(yield* policies.sweep()).toEqual([])

      using db = new Database(database)

      db.run('DELETE FROM pull_request_observations')

      expect(yield* policies.sweep()).toEqual([])
    }),
  ))

test('rechecks a policy reversal even when the same rule is enabled again before the write', () =>
  scenario(
    Effect.gen(function* () {
      const { database, finished, open, saved } = yield* fixture
      const id = yield* finished()

      yield* Effect.gen(function* () {
        const { policies, pauseSweep } = yield* open(id)

        yield* policies.update(age)

        const resume = yield* pauseSweep

        yield* policies.update({ field: 'inactivityDays', value: null })

        yield* policies.update(age)

        expect(yield* resume).toEqual([])
        expect(saved(id).lifecycle).toBeNull()
        expect(yield* policies.sweep()).toEqual([id])
      }).pipe(Effect.provide(threadDatabaseWorkers(database)))
    }),
  ))

test('abandons a matched merge when an open pull request replaces the observed state', () =>
  scenario(
    Effect.gen(function* () {
      const { project, finished, open, saved, github } = yield* fixture
      const id = yield* finished()
      const head = yield* git(project, ['rev-parse', 'HEAD'])
      const target = pullRequest(4, 'work', head)
      const { policies, pauseSweep, service } = yield* open(id)

      github.world.set(4, { ...target, state: 'Merged', mergedAt: 250, observedAt: 300 })

      yield* service.link({ id, target })

      yield* policies.update(merged)

      const resume = yield* pauseSweep

      github.world.set(4, target)

      yield* service.refresh(id)

      expect(yield* resume).toEqual([])
      expect(saved(id).lifecycle).toBeNull()
    }),
  ))

test('abandons a match if a pin and unpin restore the candidate while checkout waits', () =>
  scenario(
    Effect.gen(function* () {
      const { catalog, finished, open, saved } = yield* fixture
      const id = yield* finished()
      const { policies, pauseSweep } = yield* open(id)

      yield* policies.update(age)

      const resume = yield* pauseSweep

      yield* catalog.organization.pin(id, 201)

      yield* catalog.organization.pin(id, null)

      expect(yield* resume).toEqual([])
      expect(saved(id).lifecycle).toBeNull()
    }),
  ))

test('ages from the latest touch and does not reuse a merge from before a long absence', () =>
  scenario(
    Effect.gen(function* () {
      const { project, catalog, database, github, finished, open } = yield* fixture
      const id = yield* finished()
      const head = yield* git(project, ['rev-parse', 'HEAD'])

      const target = pullRequest(5, 'change', head, {
        state: 'Merged',
        mergedAt: 150,
        observedAt: 200,
      })

      github.world.set(5, target)

      yield* catalog.organization.pin(id, 201)

      yield* catalog.organization.pin(id, null)

      using db = new Database(database, { readonly: true })

      const row = db
        .query<{ at: number }, [string]>(
          'SELECT lifecycle_touched_at AS at FROM threads WHERE id = ?',
        )
        .get(id)

      if (!row) {
        throw new Error('Missing thread')
      }

      const { service, policies } = yield* open(id, row.at + 86_399_999)

      yield* service.link({ id, target })

      yield* policies.update(age)

      yield* policies.update(merged)

      expect(yield* policies.sweep()).toEqual([])

      yield* TestClock.adjust(1)

      expect(yield* policies.sweep()).toEqual([id])
    }),
  ))

test('shares a dirty checkout hold only within one sweep and inspects again before each write', () =>
  scenario(
    Effect.gen(function* () {
      const { project, database, authority, execution, finished, open } = yield* fixture
      const fs = yield* FileSystem.FileSystem
      const first = yield* finished()
      const second = yield* finished()
      const { service, policies } = yield* open(first)
      const file = join(project, 'draft')

      yield* policies.update(age)

      yield* fs.writeFileString(file, 'dirty')

      const afterEach = (change: Effect.Effect<void>) =>
        makeCompletionPolicies(
          database,
          authority,
          {
            ...execution,
            withIdleCheckout: (cwd, work) =>
              execution.withIdleCheckout(cwd, work).pipe(Effect.tap(change)),
          },
          service,
        ).sweep()

      expect(yield* afterEach(fs.remove(file).pipe(Effect.ignore))).toEqual([])

      expect(yield* afterEach(fs.writeFileString(file, 'new work').pipe(Effect.orDie))).toEqual(
        [first, second].toSorted().slice(0, 1),
      )
    }),
  ))

test('recovers a missing merge time once through the synchronizer only for a saved merge rule', () =>
  scenario(
    Effect.gen(function* () {
      const { project, database, authority, github, execution, finished } = yield* fixture
      const id = yield* finished()
      const head = yield* git(project, ['rev-parse', 'HEAD'])
      const target = pullRequest(6, 'change', head, { state: 'Merged', observedAt: 400 })
      const saved = yield* makePullRequestStore(database)

      yield* saved.observe(target)

      yield* saved.save({ ...target, thread: id, source: 'Manual', dismissed: 0, linkedAt: 200 })

      github.world.set(6, { ...target, mergedAt: 300 })

      yield* TestClock.setTime(86_400_200)

      const { service } = yield* start(database, github, authority)
      const policies = makeCompletionPolicies(database, authority, execution, service)
      const panel = yield* TestClock.withLive(follow(service.watch(id)))

      yield* panel.until((value) => value.checked)

      expect(yield* policies.sweep()).toEqual([])
      expect(github.queries).toEqual([])

      yield* policies.update(merged)

      expect(yield* policies.sweep()).toEqual([])

      yield* panel.until((value) => value.pullRequests[0]?.pullRequest.mergedAt === 300)

      expect(yield* policies.sweep()).toEqual([id])
      expect(github.queries).toEqual([{ branches: [], numbers: [6] }])
    }),
  ))

test('turns collaboration off and replaces completion rules that cannot be decoded', () =>
  scenario(
    Effect.gen(function* () {
      const { database, finished, open } = yield* fixture
      const { policies } = yield* open(yield* finished())

      using db = new Database(database)

      db.run("INSERT INTO workspace_settings (name, value) VALUES ('completion:', '{')")

      const off = { inactivityDays: null, merged: false, coordination: false }

      expect(yield* policies.update({ field: 'coordination', value: false })).toEqual(off)
      expect(yield* policies.get).toEqual(off)
      expect(yield* policies.sweep()).toEqual([])
      expect(yield* policies.update(age)).toEqual({ ...off, inactivityDays: 1 })
      expect(yield* policies.get).toEqual({ ...off, inactivityDays: 1 })
    }),
  ))
