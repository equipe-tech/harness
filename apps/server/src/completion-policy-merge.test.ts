import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { fixture } from './completion-policy.fixture.ts'
import { git } from './git-checkout.ts'
import { pullRequest, scenario } from './pull-request.fixture.ts'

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
