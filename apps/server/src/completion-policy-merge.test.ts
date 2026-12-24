import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'

import { fixture } from './completion-policy.fixture.ts'
import { makeCompletionPolicies } from './completion-policy.ts'
import { git } from './git-checkout.ts'
import { PullRequestHostFailure } from './github-pull-requests.ts'
import { makePullRequestStore } from './pull-request-store.ts'
import { follow, pullRequest, scenario, start } from './pull-request.fixture.ts'

const merged = { inactivityDays: null, merged: true, suggestClosed: false }

test('ages a thread with an undated input but never completes it from the merge alone', () =>
  scenario(
    Effect.gen(function* () {
      const { project, database, github, finished, open, saved } = yield* fixture
      const id = yield* finished()
      const head = yield* git(project, ['rev-parse', 'HEAD'])
      const target = pullRequest(7, 'change', head, { state: 'Merged', mergedAt: 150 })

      using db = new Database(database)

      db.run('DROP TRIGGER thread_workspace_state_update')

      db.run('UPDATE thread_events SET recorded_at = NULL WHERE thread_id = ? AND sequence = 1', [
        id,
      ])

      github.world.set(7, { ...target, observedAt: 300 })

      const { service, policies } = yield* open(id)

      yield* service.link({ id, target })

      const enabled = yield* policies.set({ ...(yield* policies.get(null)), policy: merged })

      expect(yield* policies.preview(enabled)).toMatchObject([
        { id, outcome: 'Hold', reason: 'User activity unavailable' },
      ])

      expect(yield* policies.sweep()).toEqual([])

      yield* policies.set({ ...enabled, policy: { ...merged, inactivityDays: 1 } })

      expect(yield* policies.sweep()).toEqual([id])
      expect(saved(id).lifecycle?.reason).toBe('Inactivity')
    }),
  ))

test('completes a merged thread that only another agent has ever given input', () =>
  scenario(
    Effect.gen(function* () {
      const { project, github, finished, open, saved } = yield* fixture

      const id = yield* finished(project, {
        thread: ThreadId.make('requester'),
        request: InputId.make('request'),
        kind: 'Request',
      })

      const head = yield* git(project, ['rev-parse', 'HEAD'])
      const target = pullRequest(9, 'change', head, { state: 'Merged', mergedAt: 300 })

      github.world.set(9, { ...target, observedAt: 400 })

      const { service, policies } = yield* open(id, 1000)

      yield* service.link({ id, target })

      yield* policies.set({ ...(yield* policies.get(null)), policy: merged })

      expect(yield* policies.sweep()).toEqual([id])
      expect(saved(id).lifecycle?.reason).toBe('Merged')
    }),
  ))

test('later sweeps recover a merge time after a failed read and an answer without it', () =>
  scenario(
    Effect.gen(function* () {
      const { project, database, github, execution, finished } = yield* fixture
      const id = yield* finished()
      const head = yield* git(project, ['rev-parse', 'HEAD'])
      const target = pullRequest(8, 'change', head, { state: 'Merged', observedAt: 400 })
      const store = yield* makePullRequestStore(database)

      yield* store.observe(target)

      yield* store.save({ ...target, thread: id, source: 'Manual', dismissed: 0, linkedAt: 200 })

      yield* TestClock.setTime(1000)

      const { service } = yield* start(database, github)
      const policies = makeCompletionPolicies(database, execution, service)
      const panel = yield* TestClock.withLive(follow(service.watch(id)))

      yield* panel.until(({ checked }) => checked)

      yield* policies.set({ ...(yield* policies.get(null)), policy: merged })

      github.behavior.observing = Effect.fail(
        new PullRequestHostFailure({ hold: { reason: 'Offline', until: null } }),
      )

      expect(yield* policies.sweep()).toEqual([])

      yield* panel.until(({ hold }) => hold?.reason === 'Offline')

      github.behavior.observing = Effect.void

      github.world.set(8, { ...target, title: 'Merged without a time' })

      expect(yield* policies.sweep()).toEqual([])

      yield* TestClock.adjust('10 minutes')

      yield* panel.until(({ pullRequests }) =>
        pullRequests.some(({ pullRequest: { title } }) => title === 'Merged without a time'),
      )

      github.world.set(8, { ...target, mergedAt: 300 })

      expect(yield* policies.sweep()).toEqual([])

      yield* TestClock.adjust('10 minutes')

      yield* panel.until(({ pullRequests }) => pullRequests[0]?.pullRequest.mergedAt === 300)

      expect(github.queries).toEqual([
        { branches: [], numbers: [8] },
        { branches: [], numbers: [8] },
        { branches: [], numbers: [8] },
      ])

      const reopened = yield* TestClock.withLive(follow(service.watch(id)))

      yield* reopened.until(({ repository }) => repository !== null)

      expect(yield* policies.sweep()).toEqual([id])
    }),
  ))
