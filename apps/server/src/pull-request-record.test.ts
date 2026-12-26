import { expect, test } from 'bun:test'

import type { PullRequest } from '@harness/contracts/pull-request'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'

import { PullRequestHostFailure } from './github-pull-requests.ts'
import {
  fakeGitHub,
  follow,
  gate,
  pullRequest,
  push,
  scenario,
  server,
  start,
  worktree,
} from './pull-request.fixture.ts'

const followed = Effect.gen(function* () {
  const fixture = yield* server()
  const { cwd, head, id, github } = yield* fixture.pushedThread('feat/record')

  github.world.set(21, pullRequest(21, 'feat/record', head))

  const started = yield* start(fixture.database, github, yield* makeThreadAuthority)

  yield* started.service.refresh(id)

  return { ...fixture, ...started, cwd, head, id, github }
})

const target = { owner: 'acme', name: 'widgets', number: 21 }

test('shows on every surface what the page of a pull request read', () =>
  scenario(
    Effect.gen(function* () {
      const { service, github, head, id } = yield* followed
      const badges = yield* TestClock.withLive(follow(service.badges))
      const records = yield* TestClock.withLive(follow(service.followed))

      yield* badges.until(([badge]) => badge?.status.kind === 'Ready')

      yield* records.until(([record]) => record?.status.kind === 'Ready')

      github.world.set(21, pullRequest(21, 'feat/record', head, { unresolved: 2, observedAt: 2 }))

      yield* service.detail({ id, target })

      const unresolved = { kind: 'Unresolved' as const, count: 2 }

      expect(yield* badges.next).toMatchObject([{ number: 21, status: unresolved }])

      expect(yield* records.next).toEqual([
        {
          ...target,
          title: 'Change 21',
          state: 'Open',
          status: unresolved,
          stale: false,
          diff: { additions: 1, deletions: 0 },
        },
      ])
    }),
  ))

test('keeps a newer state when the page of a pull request answers late', () =>
  scenario(
    Effect.gen(function* () {
      const { service, github, head, id } = yield* followed
      const slow = yield* gate

      github.behavior.detailing = slow.wait

      const page = yield* service.detail({ id, target }).pipe(Effect.forkScoped)

      yield* Deferred.await(slow.entered)

      github.world.set(21, pullRequest(21, 'feat/record', head, { state: 'Merged' }))

      yield* service.refresh(id)

      yield* Deferred.succeed(slow.released, undefined)

      const read = yield* Fiber.join(page)

      expect(read.pullRequest.state).toBe('Merged')

      const badges = yield* TestClock.withLive(follow(service.badges))

      expect(yield* badges.next).toMatchObject([{ state: 'Merged', status: { kind: 'Merged' } }])
    }),
  ))

test('reads a followed pull request again when a link reports another state', () =>
  scenario(
    Effect.gen(function* () {
      const { service, github, head } = yield* followed
      const badges = yield* TestClock.withLive(follow(service.badges))

      yield* badges.until((value) => value.length === 1)

      const reads = github.queries.length

      service.noticed(target, 'Open')

      yield* TestClock.withLive(Effect.sleep('200 millis'))

      expect(github.queries.length).toBe(reads)

      github.world.set(21, pullRequest(21, 'feat/record', head, { state: 'Merged' }))

      service.noticed(target, 'Merged')

      yield* badges.until(([badge]) => badge?.state === 'Merged')

      expect(github.queries.length).toBe(reads + 1)
    }),
  ))

test('finds a pull request that a command created while the run continues', () =>
  scenario(
    Effect.gen(function* () {
      const { database, project, thread } = yield* server()
      const cwd = yield* worktree(project, 'feat/created')
      const github = fakeGitHub()

      yield* push(cwd, 'feat/created')

      const id = yield* thread(cwd)
      const sibling = yield* thread(project)
      const authority = yield* makeThreadAuthority
      const { service, remoteCommands } = yield* start(database, github, authority)

      yield* service.refresh(id)

      const badges = yield* TestClock.withLive(follow(service.badges))
      const finish = yield* Deferred.make<void>()

      yield* authority
        .withOwnership(id, (owner) => owner.trackRun(Deferred.await(finish)))
        .pipe(Effect.forkScoped)

      github.world.set(21, pullRequest(21, 'feat/created', 'a'.repeat(40)))

      const reads = github.queries.length

      remoteCommands.ended({ thread: sibling, cwd: project, reach: 'OpenInProject' })

      yield* TestClock.adjust('600 millis')

      remoteCommands.ended({ thread: id, cwd, reach: 'Checkout' })

      yield* TestClock.adjust('600 millis')

      yield* TestClock.withLive(Effect.sleep('200 millis'))

      expect(github.queries.length).toBe(reads)

      yield* TestClock.adjust('400 millis')

      yield* badges.until((value) => value.some(({ id: badged }) => badged === id))

      expect(github.queries.length).toBe(reads + 1)

      github.world.set(21, pullRequest(21, 'feat/created', 'a'.repeat(40), { checks: 'Pending' }))

      yield* TestClock.adjust('4 seconds').pipe(
        Effect.andThen(TestClock.withLive(Effect.sleep('50 millis'))),
        Effect.repeat({ times: 3 }),
      )

      yield* badges.until(([badge]) => badge?.status.kind === 'ChecksRunning')
    }),
  ))

test('reads a closed pull request again after another checkout reopens it', () =>
  scenario(
    Effect.gen(function* () {
      const { service, github, head, id, project, thread, remoteCommands } = yield* followed
      const elsewhere = yield* thread(project)

      github.world.set(21, pullRequest(21, 'feat/record', head, { state: 'Closed' }))

      yield* service.refresh(id)

      const badges = yield* TestClock.withLive(follow(service.badges))

      yield* badges.until(([badge]) => badge?.state === 'Closed')

      github.world.set(21, pullRequest(21, 'feat/record', head))

      remoteCommands.ended({ thread: elsewhere, cwd: project, reach: 'Project' })

      yield* TestClock.adjust('2 seconds')

      expect(yield* badges.next).toMatchObject([{ state: 'Open' }])
    }),
  ))

const layerOf = ({
  owner: _owner,
  name: _name,
  checkRuns: _checkRuns,
  queue: _queue,
  observedAt: _observedAt,
  ...layer
}: PullRequest) => layer

const stackedOn = (below: PullRequest, top: PullRequest): PullRequest => ({
  ...top,
  stack: {
    source: 'Native',
    base: 'main',
    position: 2,
    layers: [layerOf(below), layerOf(top)],
  },
})

test('shows what the page of a layer without a thread read, and reads it after a hover', () =>
  scenario(
    Effect.gen(function* () {
      const { service, github, head, id } = yield* followed
      const below = pullRequest(20, 'feat/below', head)
      const top = pullRequest(21, 'feat/record', head)

      github.world.set(21, stackedOn(below, top))

      yield* service.refresh(id)

      const records = yield* TestClock.withLive(follow(service.followed))

      yield* records.until(([layer]) => layer?.number === 20 && layer.status.kind === 'Ready')

      github.world.set(
        20,
        pullRequest(20, 'feat/below', head, {
          checks: 'Failing',
          checkRuns: [{ name: 'deploy', state: 'Failing', url: null, reason: 'ActionRequired' }],
          observedAt: 2,
        }),
      )

      yield* service.detail({ id, target: { ...target, number: 20 } })

      expect((yield* records.next)[0]).toMatchObject({
        number: 20,
        status: { kind: 'ApprovalNeeded', count: 1 },
      })

      github.world.set(
        21,
        stackedOn({ ...below, state: 'Merged' }, { ...top, observedAt: 3, updatedAt: 99 }),
      )

      service.noticed({ ...target, number: 20 }, 'Merged')

      yield* records.until(([layer]) => layer?.state === 'Merged')
    }),
  ))

test('updates the thread of a layer when the stack above it was read later', () =>
  scenario(
    Effect.gen(function* () {
      const { service, github, head, project, thread, id } = yield* followed
      const cwd = yield* worktree(project, 'feat/below')

      yield* push(cwd, 'feat/below')

      const lower = yield* thread(cwd)
      const below = pullRequest(20, 'feat/below', head)
      const top = pullRequest(21, 'feat/record', head)

      github.world.set(20, below)

      yield* service.refresh(lower)

      const badges = yield* TestClock.withLive(follow(service.badges))
      const records = yield* TestClock.withLive(follow(service.followed))

      yield* badges.until((all) => all.some((badge) => badge.id === lower && badge.number === 20))

      github.world.set(21, stackedOn({ ...below, state: 'Merged' }, { ...top, observedAt: 2 }))

      yield* service.refresh(id)

      yield* badges.until((all) =>
        all.some((badge) => badge.id === lower && badge.status.kind === 'Merged'),
      )

      yield* records.until(([layer]) => layer?.number === 20 && layer.state === 'Merged')
    }),
  ))

test('keeps the limit of GitHub after a page that loaded, and marks the last known state', () =>
  scenario(
    Effect.gen(function* () {
      const { service, github, id } = yield* followed
      const slow = yield* gate

      github.behavior.detailing = slow.wait

      const page = yield* service.detail({ id, target }).pipe(Effect.forkScoped)

      yield* Deferred.await(slow.entered)

      github.behavior.observing = Effect.fail(
        new PullRequestHostFailure({ hold: { reason: 'RateLimited', until: null } }),
      )

      yield* Effect.result(service.refresh(id))

      yield* Deferred.succeed(slow.released, undefined)

      yield* Fiber.join(page)

      const badges = yield* TestClock.withLive(follow(service.badges))
      const records = yield* TestClock.withLive(follow(service.followed))

      expect(yield* badges.next).toMatchObject([{ number: 21, stale: true }])

      expect(yield* records.next).toMatchObject([{ number: 21, stale: true }])
    }),
  ))

test('keeps the badges that an open tab of an older version reads', () =>
  scenario(
    Effect.gen(function* () {
      const { service, github, head, id } = yield* followed

      github.world.set(
        21,
        pullRequest(21, 'feat/record', head, {
          checks: 'Failing',
          checkRuns: [{ name: 'test', state: 'Failing', url: null }],
        }),
      )

      yield* service.refresh(id)

      const badges = yield* TestClock.withLive(follow(service.legacyBadges))

      expect(yield* badges.next).toEqual([
        {
          id,
          number: 21,
          state: 'Open',
          checks: 'Failing',
          attention: 'Checks',
          review: 'None',
          merge: 'Clean',
          failing: 1,
          running: 0,
          passed: 0,
          blocker: null,
          stale: false,
          others: 0,
        },
      ])
    }),
  ))
