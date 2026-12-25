import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { PullRequestError } from '@harness/contracts/pull-request'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Exit, Fiber, FileSystem } from 'effect'

import { git } from './git-checkout.ts'
import type { PullRequestHostFailure } from './github-pull-requests.ts'
import {
  commit,
  environment,
  fakeGitHub,
  follow,
  gate,
  pullRequest,
  push,
  server,
  start,
  worktree,
} from './pull-request.fixture.ts'
import { failure, run } from './scenario.test-utils.ts'

const published = Effect.gen(function* () {
  const fixture = yield* server()
  const cwd = yield* worktree(fixture.project, 'feat/panel')
  const head = yield* commit(cwd, 'panel')

  yield* push(cwd, 'feat/panel')

  const id = yield* fixture.thread(cwd)
  const github = fakeGitHub()

  github.world.set(21, pullRequest(21, 'feat/panel', head))

  return {
    ...fixture,
    ...(yield* start(fixture.database, github, yield* makeThreadAuthority)),
    cwd,
    head,
    id,
    github,
  }
})

test('shows the checkout before GitHub answers and follows the checkout while watched', () =>
  run(
    Effect.gen(function* () {
      const { service, changes, cwd, id, github } = yield* published
      const fs = yield* FileSystem.FileSystem
      const slow = yield* gate

      github.behavior.observing = slow.wait

      const panel = yield* follow(service.watch(id))

      expect(yield* panel.next).toMatchObject({
        branch: 'feat/panel',
        worktree: true,
        repository: { owner: 'acme', name: 'widgets' },
        pullRequests: [],
        checked: false,
        hold: null,
      })

      yield* Deferred.succeed(slow.released, undefined)

      yield* panel.until(
        (value) => value.checked && value.pullRequests.length === 1 && value.changes !== null,
      )

      yield* fs.writeFileString(join(cwd, 'draft.txt'), 'draft\n')

      changes.publish(id, 'Durable')

      const dirty = yield* panel.until((value) => (value.changes?.total ?? 0) > 0)

      expect(dirty.changes?.files).toEqual([{ path: 'draft.txt', state: 'Untracked' }])
    }),
  ))

test('counts no unsent commits after a squash merge deleted the remote branch', () =>
  run(
    Effect.gen(function* () {
      const { service, changes, cwd, head, id, github } = yield* published
      const fs = yield* FileSystem.FileSystem

      yield* service.refresh(id)

      github.world.set(21, pullRequest(21, 'feat/panel', head, { state: 'Merged' }))

      yield* git(cwd, ['update-ref', '-d', 'refs/remotes/origin/feat/panel'])

      yield* service.refresh(id)

      const panel = yield* follow(service.watch(id))
      const landed = yield* panel.until(({ changes }) => changes !== null)

      expect(landed.pullRequests).toMatchObject([
        { current: true, pullRequest: { number: 21, state: 'Merged' } },
      ])

      expect(landed.changes).toMatchObject({ published: false, ahead: 0, total: 0 })

      yield* service.refresh(id)

      yield* commit(cwd, 'after the merge')

      yield* fs.writeFileString(join(cwd, 'draft.txt'), 'draft\n')

      changes.publish(id, 'Durable')

      const later = yield* panel.until((value) => (value.changes?.total ?? 0) > 0)

      expect(later.changes?.ahead).toBe(2)
    }),
  ))

test('sends badges again only when something visible changes', () =>
  run(
    Effect.gen(function* () {
      const { service, head, id, github } = yield* published
      const badges = yield* follow(service.badges)

      yield* badges.until((value) => value.length === 1)

      github.world.set(
        21,
        pullRequest(21, 'feat/panel', head, { additions: 50, observedAt: 9, updatedAt: 30 }),
      )

      yield* service.refresh(id)

      github.world.set(21, pullRequest(21, 'feat/panel', head, { checks: 'Failing' }))

      yield* service.refresh(id)

      expect(yield* badges.next).toEqual([
        {
          id,
          number: 21,
          state: 'Open',
          checks: 'Failing',
          attention: 'Checks',
          review: 'None',
          merge: 'Clean',
          failing: 0,
          running: 0,
          passed: 0,
          blocker: null,
          stale: false,
          others: 0,
        },
      ])
    }),
  ))

test('keeps a started merge after the client leaves and reports its failure', () =>
  run(
    Effect.gen(function* () {
      const { service, head, id, github, project, thread } = yield* published
      const starting = yield* gate
      const other = yield* thread(project)

      const completion = yield* Deferred.make<never, PullRequestError | PullRequestHostFailure>()

      github.behavior.merging = Effect.as(starting.wait, {
        outcome: 'Started',
        completion: Deferred.await(completion),
      })

      yield* service.refresh(id)

      github.world.set(22, pullRequest(22, 'feat/elsewhere', head))

      yield* service.link({ id: other, target: { owner: 'acme', name: 'widgets', number: 22 } })

      const request = {
        id,
        target: { owner: 'acme', name: 'widgets', number: 21 },
        base: 'main',
        head,
        queued: false,
      } as const

      const client = yield* service.merge(request).pipe(Effect.forkScoped)

      yield* Deferred.await(starting.entered)

      yield* Fiber.interrupt(client)

      expect(github.merges).toEqual([{ target: request.target, base: 'main', head, queued: false }])

      const panel = yield* follow(service.watch(id))

      yield* panel.until((value) => value.merge?.state === 'Running')

      expect(failure(yield* Effect.result(service.merge(request)))).toMatchObject({
        reason: 'Busy',
      })

      yield* Deferred.succeed(starting.released, undefined)

      yield* Deferred.fail(
        completion,
        new PullRequestError({ reason: 'Refused', detail: 'Branch protection.' }),
      )

      const failed = yield* panel.until((value) => value.merge?.state === 'Failed')

      expect(failed.merge).toEqual({ number: 21, state: 'Failed', detail: 'Branch protection.' })

      yield* service.refresh(other)

      expect((yield* environment(service, id))?.merge).toMatchObject({ state: 'Failed' })

      yield* service.refresh(id)

      yield* panel.until((value) => value.merge === null)

      github.behavior.merging = Effect.die('the completion broke')

      expect(Exit.isFailure(yield* Effect.exit(service.merge(request)))).toBe(true)

      github.behavior.merging = Effect.succeed({
        outcome: 'Started',
        completion: Effect.die('the completion broke'),
      })

      expect(yield* service.merge(request)).toBe('Started')

      const died = yield* panel.until((value) => value.merge?.state === 'Failed')

      expect(died.merge?.number).toBe(21)

      github.behavior.merging = Effect.succeed({ outcome: 'Merged' })

      expect(yield* service.merge(request)).toBe('Merged')

      yield* panel.until((value) => value.merge === null)

      github.behavior.merging = Effect.succeed({
        outcome: 'Started',
        completion: Effect.interrupt,
      })

      expect(yield* service.merge(request)).toBe('Started')

      yield* panel.until((value) => value.merge?.state === 'Failed')
    }),
  ))
