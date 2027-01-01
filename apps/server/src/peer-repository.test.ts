import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { revisesPeers } from '@harness/agent-loop/run-authority'
import { Effect, FileSystem } from 'effect'

import { opened } from './board-dispatch.fixture.ts'
import { branchExists, git } from './git-checkout.ts'
import { approvedStart, recoveredStart, saveStart } from './peer-recovery.fixture.ts'
import { makeRequestDelivery, trackRequest } from './request-delivery.ts'
import { run, tagged } from './scenario.test-utils.ts'
import { conversation, requestServer } from './thread-requests.fixture.ts'
import { commit } from './worktree-placement.fixture.ts'

const tracking = 'refs/remotes/origin/main'

const propose = Effect.fnUntraced(function* (address: string) {
  const { project, source, database, directory, plan } = yield* opened

  const { authority, coordination } = yield* requestServer(
    database,
    directory,
    conversation(new Map()),
    () => join(directory, 'checkouts'),
    undefined,
    undefined,
    { teamPlanning: true },
  )

  yield* git(project, ['init', '--initial-branch=main'])

  yield* git(project, [...commit, '--allow-empty', '-m', 'Base'])

  yield* git(project, ['remote', 'add', 'origin', 'review:'])

  yield* git(project, ['config', 'url.' + address + '.insteadOf', 'review:'])

  yield* git(project, ['update-ref', tracking, 'main'])

  const start = yield* Effect.fromNullishOr(coordination.startPeers)

  const command = start(plan('propose'), {
    revision: 1,
    peers: [{ title: 'Reviewer', task: 'Review', checkout: 'new', base: 'origin/main' }],
  })

  return yield* authority.withOwnership(source, (owner) => owner.trackRun(command))
})

test('the proposal binds the effective fetch URL without userinfo and a different destination counts as a revision', () =>
  run(
    Effect.gen(function* () {
      const result = yield* propose(
        'https://reader:fixture-pass@EXAMPLE.invalid:8443/Case/Repo.git',
      )

      if (result._tag !== 'Confirm' || !result.proposal.expansion) {
        return yield* Effect.die('Expected a peer proposal')
      }

      const {
        proposal,
        proposal: { audience, expansion },
      } = result

      const [placement] = expansion.placements
      const prior = { action: 'Revise', proposal } as const
      const repository = 'https://example.invalid:8443/Case/Repo.git'

      expect(JSON.stringify(result)).not.toContain('fixture-pass')
      expect(JSON.stringify(result)).not.toContain('reader:')
      expect(placement.repository).toBe(repository)
      expect(revisesPeers(prior, expansion, audience)).toBe(false)

      expect(
        revisesPeers(
          prior,
          {
            ...expansion,
            placements: [
              { ...placement, repository: 'https://example.invalid:8443/case/Repo.git' },
            ],
          },
          audience,
        ),
      ).toBe(true)
    }),
  ))

test('a remote containing a query is refused without exposing it in a tool failure', () =>
  run(
    Effect.gen(function* () {
      const result = yield* Effect.result(
        propose('https://example.invalid/repo?token=private-fixture'),
      )

      expect(result).toMatchObject({ _tag: 'Failure', failure: { _tag: 'ToolFailure' } })
      expect(JSON.stringify(result)).not.toContain('private-fixture')
    }),
  ))

const approvedRemote = Effect.gen(function* () {
  const approved = yield* approvedStart(true, true)
  const { directory, project } = approved
  const other = join(directory, 'replacement')

  yield* git(project, ['init', '--initial-branch=main'])

  yield* git(project, [...commit, '--allow-empty', '-m', 'Approved'])

  yield* git(project, ['remote', 'add', 'origin', project])

  yield* git(project, ['update-ref', tracking, 'main'])

  yield* git(project, ['init', '--initial-branch=main', other])

  yield* git(other, [...commit, '--allow-empty', '-m', 'Replacement'])

  return { approved, project, other }
})

test('recovery refuses a repointed peer remote before fetching objects or updating the tracking ref', () =>
  run(
    Effect.gen(function* () {
      const { approved, project, other } = yield* approvedRemote
      const team = yield* saveStart(approved)
      const before = yield* git(project, ['rev-parse', tracking])
      const replacement = yield* git(other, ['rev-parse', 'HEAD'])

      yield* git(project, ['remote', 'set-url', 'origin', other])

      const { origin, peer } = yield* recoveredStart(team)

      expect(tagged(origin, 'ThreadRequestClosed')).toMatchObject([
        { request: team.request, status: 'unavailable', reason: 'Unauthorized' },
      ])

      expect(peer).toEqual([])
      expect(yield* git(project, ['rev-parse', tracking])).toBe(before)
      expect(yield* Effect.isFailure(git(project, ['cat-file', '-e', replacement]))).toBe(true)
      expect(yield* branchExists(project, 'investigate')).toBe(false)
    }),
  ))

test('an unchanged repository reached via an equivalent file URL uses the fetched tip', () =>
  run(
    Effect.gen(function* () {
      const { approved, project } = yield* approvedRemote
      const team = yield* saveStart(approved)
      const fs = yield* FileSystem.FileSystem

      yield* git(project, [
        'remote',
        'set-url',
        'origin',
        Bun.pathToFileURL(yield* fs.realPath(project)).href,
      ])

      yield* git(project, [...commit, '--allow-empty', '-m', 'Ahead'])

      const { origin, peer } = yield* recoveredStart(team)

      expect(tagged(origin, 'ThreadRequestClosed')).toMatchObject([{ status: 'completed' }])
      expect(tagged(peer, 'InputAccepted')).toHaveLength(1)

      expect(yield* git(project, ['rev-parse', 'investigate'])).toBe(
        yield* git(project, ['rev-parse', 'main']),
      )
    }),
  ))

test('a saved remote approval without a repository fails closed before a new checkout', () =>
  run(
    Effect.gen(function* () {
      const { approved, project } = yield* approvedRemote
      const team = yield* saveStart(approved)
      const { sql } = team
      const before = yield* git(project, ['rev-parse', tracking])

      yield* sql`UPDATE board_operations SET command=json_remove(command, '$[1].expansion.placements[0].repository')
        WHERE id IN (SELECT operation FROM board_peer_starts)`

      yield* git(project, [...commit, '--allow-empty', '-m', 'Unapproved'])

      const { origin } = yield* recoveredStart(team)

      expect(tagged(origin, 'ThreadRequestClosed')).toMatchObject([
        { status: 'unavailable', reason: 'Unauthorized' },
      ])

      expect(yield* git(project, ['rev-parse', tracking])).toBe(before)
      expect(yield* sql`SELECT id FROM agent_thread_starts`).toEqual([])
    }),
  ))

test.each(['fetch', 'publish'])(
  'a destination change at %s cannot populate the remote cache or start the peer',
  (at) =>
    run(
      Effect.gen(function* () {
        const { approved, project, other } = yield* approvedRemote
        const { database, directory, sql, source, store, policy } = approved

        const { execution, creation } = yield* requestServer(
          database,
          directory,
          conversation(new Map()),
          () => join(directory, 'checkouts'),
        )

        const { intent } = yield* saveStart(approved)
        const before = yield* git(project, ['rev-parse', tracking])
        const replacement = yield* git(other, ['rev-parse', 'HEAD'])

        yield* git(project, [...commit, '--allow-empty', '-m', 'Ahead'])

        const change = (stage: string) =>
          stage === at
            ? git(project, ['remote', 'set-url', 'origin', other]).pipe(Effect.orDie)
            : Effect.void

        const { prefetch, reconcile } = makeRequestDelivery(store, policy, {
          ...execution,
          place: creation.placeAgent,
          invitationReader: sql,
          fetchBase: (target, request, publish = (update) => update, repository) =>
            change('fetch').pipe(
              Effect.andThen(
                creation.fetchAgentBase(
                  target,
                  request,
                  (update) => change('publish').pipe(Effect.andThen(publish(update))),
                  repository,
                ),
              ),
            ),
        })

        const entry = trackRequest(source, project, intent, true)

        yield* prefetch(entry)

        expect(yield* git(project, ['remote', 'get-url', 'origin'])).toBe(other)

        yield* git(project, ['remote', 'set-url', 'origin', project])

        yield* reconcile(entry)

        expect(tagged(yield* store.read(source), 'ThreadRequestClosed')).toMatchObject([
          { status: 'unavailable', reason: 'Unauthorized' },
        ])

        expect(yield* git(project, ['rev-parse', tracking])).toBe(before)
        expect(yield* Effect.isFailure(git(project, ['cat-file', '-e', replacement]))).toBe(true)
        expect(yield* branchExists(project, 'investigate')).toBe(false)
      }),
    ),
)
