import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Layer, Option } from 'effect'

import { git, localBranches } from './git-checkout.ts'
import { remote } from './remote-project.fixture.ts'
import { prepareRemoteBase } from './remote-project.ts'
import { pollUntil, run } from './scenario.test-utils.ts'
import { ThreadDeletion, threadDeletionLayer } from './thread-deletion.ts'
import { ThreadExecution } from './thread-execution.ts'
import { restart } from './worktree-placement.fixture.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'

const blocked = Effect.gen(function* () {
  const scenario = yield* remote()
  const { project, reader, input, creation, threads, advance } = scenario
  const chosen = yield* advance
  const request = { ...input, checkout: { ...input.checkout, name: 'taken' } }

  yield* git(project, ['branch', 'taken'])

  const id = yield* creation.create(request)
  const read = reader.GetThread({ id })
  const failure = yield* pollUntil(read, (detail) => !!detail.startup?.failure)
  const { allocation } = Option.getOrThrow(yield* threads.starts.remote(id))

  expect(failure.startup?.failure).toBe('BranchNameConflict')

  const ref = `refs/harness/starts/${allocation}`
  const pinned = git(project, ['for-each-ref', '--format=%(objectname)', ref])

  return { ...scenario, request, read, id, ref, pinned, chosen }
})

test('a failed placement retains its chosen commit through forced updates and pruning, then releases it', () =>
  run(
    Effect.gen(function* () {
      const scenario = yield* blocked
      const { id, project, origin, first, read, request, pinned, chosen, threads } = scenario

      yield* git(origin, ['reset', '--hard', first])

      yield* git(project, ['fetch', '--quiet', '--force', 'origin'])

      yield* git(project, ['reflog', 'expire', '--expire=now', '--all'])

      yield* git(project, ['gc', '--prune=now'])

      expect(yield* git(project, ['cat-file', '-t', chosen])).toBe('commit')
      expect(yield* pinned).toBe(chosen)

      yield* git(project, ['branch', '-m', 'taken', 'original'])

      const reopened = yield* restart(scenario)

      expect(yield* reopened.create(request)).toBe(id)

      expect(
        (yield* pollUntil(read, (detail) => !detail.starting || !!detail.startup?.failure)).startup,
      ).toBeUndefined()

      const { cwd } = Option.getOrThrow(yield* threads.find(id))

      expect(yield* git(cwd, ['rev-parse', 'HEAD'])).toBe(chosen)
      expect(yield* pinned).toBe('')
    }),
  ))

test.each([
  ['owned', false, () => ''],
  ['changed', true, (first: string) => first],
] as const)(
  'deletion preserves foreign refs and only removes the owned pin: %s',
  (_, replaced, expected) =>
    run(
      Effect.gen(function* () {
        const { execution, authority, reclaim, threads, project, id, ref, pinned, chosen, first } =
          yield* blocked

        expect(yield* pinned).toBe(chosen)

        if (replaced) {
          yield* git(project, ['update-ref', ref, first, chosen])
        }

        const services = Layer.mergeAll(
          Layer.succeed(ThreadCatalog, threads),
          Layer.succeed(WorktreeReclaim, reclaim),
          Layer.succeed(ThreadExecution, execution),
        )

        const deletion = yield* ThreadDeletion.pipe(
          Effect.provide(threadDeletionLayer(authority).pipe(Layer.provide(services))),
        )

        yield* deletion.remove(id, yield* deletion.impact(id))

        expect(yield* pinned).toBe(expected(first))
        expect(yield* git(project, ['rev-parse', 'refs/remotes/origin/next'])).toBe(chosen)
      }),
    ),
)

test('a replacement commit cannot supply files for a remote start', () =>
  run(
    Effect.gen(function* () {
      const { project, creation, input, provider, reader, first } = yield* remote()

      yield* git(project, ['replace', first, 'main'])

      const id = yield* creation.create(input)

      const state = yield* pollUntil(
        reader.GetThread({ id }),
        (detail) => !detail.starting || !!detail.startup?.failure,
      )

      expect(state.startup?.failure).toBe('WorktreeConflict')
      expect(yield* localBranches(project)).toEqual(['main'])
      expect(yield* git(project, ['replace', '-l'])).toBe(first)
      expect(provider.requests).toEqual([])
    }),
  ))

test('a pinned receipt does not make an unauthenticated remote eligible for reuse', () =>
  run(
    Effect.gen(function* () {
      const { project, threads, input, first } = yield* remote()

      const { id } = yield* threads.starts
        .reserve(input)
        .pipe(Effect.filterOrFail((result) => result._tag === 'Start'))

      yield* threads.starts.pinHead(id, input.inputId, first)

      for (const scheme of ['http', 'git']) {
        yield* git(project, [
          'remote',
          'set-url',
          'origin',
          `${scheme}://github.com/team/atlas.git`,
        ])

        expect((yield* Effect.flip(prepareRemoteBase(threads, id, input))).reason).toBe(
          'RemoteMissing',
        )
      }
    }),
  ))

test('reconciles a retained Git ref after interruption before the SQLite pin, without fetching again', () =>
  run(
    Effect.gen(function* () {
      const { database, threads, id, request, project, upload, fs, chosen, pinned } = yield* blocked

      yield* Effect.sync(() => {
        using db = new Database(database)

        db.run('UPDATE remote_thread_starts SET head = NULL WHERE id = ?', [id])
      })

      yield* fs.remove(upload)

      expect((yield* prepareRemoteBase(threads, id, request)).head).toBe(chosen)
      expect(Option.getOrThrow(yield* threads.starts.remote(id)).head).toBe(chosen)
      expect(yield* pinned).toBe(chosen)
      expect(yield* git(project, ['for-each-ref', 'refs/harness/fetches'])).toBe('')
    }),
  ))
