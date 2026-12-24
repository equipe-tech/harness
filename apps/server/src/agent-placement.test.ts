import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Fiber, Layer, Option } from 'effect'

import { git, localBranches } from './git-checkout.ts'
import { run } from './scenario.test-utils.ts'
import { ThreadCreation, threadCreationLayer } from './thread-creation.ts'
import { ThreadExecution } from './thread-execution.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'
import { commit, placement } from './worktree-placement.fixture.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'

const target = ThreadId.make('recipient')

const restart = ({
  database,
  provider,
  project,
  root,
  execution,
  reclaim,
}: Effect.Success<ReturnType<typeof placement>>) =>
  Layer.build(
    threadCreationLayer(
      () => provider.layer,
      () => root,
      project,
    ).pipe(
      Layer.provide([
        threadCatalogLayer(database),
        Layer.succeed(WorktreeReclaim, reclaim),
        Layer.succeed(ThreadExecution, execution),
      ]),
    ),
  ).pipe(Effect.map(Context.get(ThreadCreation)))

test('places one independent checkout without submitting and preserves a later rename and deletion', async () => {
  await run(
    Effect.gen(function* () {
      const inside = yield* Deferred.make<void>()
      const proceed = yield* Deferred.make<void>()

      const scenario = yield* placement({
        beforeInstructions: () =>
          Deferred.succeed(inside, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
      })

      const { creation, threads, request, database, project, provider, fs } = scenario
      const reader = yield* WorkspaceReader.pipe(Effect.provide(localWorkspace(database)))

      const input = {
        ...request,
        checkout: { ...request.checkout, base: 'main' },
        background: true as const,
      }

      yield* fs.writeFileString(join(project, 'AGENTS.md'), 'Read the API contract.')

      yield* git(project, ['add', 'AGENTS.md'])

      yield* git(project, [...commit, '-m', 'Instructions'])

      yield* fs.writeFileString(join(project, 'AGENTS.md'), 'Uncommitted.')

      if (!creation.placeAgent) {
        return yield* Effect.die('Expected internal placement')
      }

      const place = creation.placeAgent(target, input, 'Client review')
      const first = yield* Effect.forkChild(place)

      yield* Deferred.await(inside)

      const retry = yield* Effect.forkChild(place, { startImmediately: true })

      expect((yield* creation.create(input).pipe(Effect.flip)).reason).toBe('InvalidInput')
      expect(yield* threads.starts.unfinished).toEqual([])

      yield* Deferred.succeed(proceed, undefined)

      yield* Fiber.join(first)

      yield* Fiber.join(retry)

      const saved = Option.getOrThrow(yield* threads.find(target))

      expect(saved.coordinator).toBeNull()
      expect(saved.systemPrompt).toContain('Read the API contract.')
      expect(saved.systemPrompt).not.toContain('Uncommitted.')
      expect(yield* threads.createdBy(input.inputId)).toEqual(Option.some(target))

      expect(yield* reader.GetThread({ id: target })).toMatchObject({
        title: 'Client review',
        timeline: [],
      })

      expect(Option.getOrThrow(yield* threads.branches.find(saved.cwd)).owner).toBe(target)

      yield* threads.organization.rename(target, 'Keep this title')

      const reopened = yield* restart(scenario)

      if (!reopened.placeAgent) {
        return yield* Effect.die('Expected internal placement')
      }

      const replay = reopened.placeAgent(target, input, 'Client review')

      yield* replay

      expect((yield* reader.GetThread({ id: target })).title).toBe('Keep this title')
      expect((yield* reopened.create(input).pipe(Effect.flip)).reason).toBe('InvalidInput')

      expect(
        (yield* reopened.create({ ...request, checkout: input.checkout }).pipe(Effect.flip)).reason,
      ).toBe('InvalidInput')

      yield* threads.deletions.remove(target, [{ id: target, sequence: 0 }], null)

      expect((yield* replay.pipe(Effect.flip)).reason).toBe('NotFound')
      expect(yield* threads.find(target)).toEqual(Option.none())
      expect((yield* localBranches(project)).toSorted()).toEqual(['harness/f7a313785dd5', 'main'])
      expect(provider.requests).toEqual([])
    }),
  )
})

test('recovers a reserved worktree after a crash before catalog placement without a public startup', async () => {
  await run(
    Effect.gen(function* () {
      const scenario = yield* placement()
      const { project, request, threads, root, fs, provider } = scenario
      const input = { ...request, checkout: { ...request.checkout, base: 'main' } }
      const reserved = yield* threads.starts.reserveAgent(target, input)

      if (reserved._tag !== 'Start') {
        return yield* Effect.die('Expected a new reservation')
      }

      const path = join(root, reserved.allocation)
      const token = 'harness-placement-' + reserved.allocation
      const head = yield* git(project, ['rev-parse', 'HEAD'])

      yield* git(project, [
        'update-ref',
        '--create-reflog',
        '-m',
        token,
        'refs/heads/harness/f7a313785dd5',
        head,
        '',
      ])

      yield* git(project, [
        'worktree',
        'add',
        '--lock',
        '--reason',
        token,
        join(yield* fs.realPath(root), reserved.allocation),
        'harness/f7a313785dd5',
      ])

      const creation = yield* restart(scenario)

      if (!creation.placeAgent) {
        return yield* Effect.die('Expected internal placement')
      }

      expect(yield* threads.starts.unfinished).toEqual([])
      expect((yield* creation.create(input).pipe(Effect.flip)).reason).toBe('InvalidInput')

      const lateInsert = threads.create({
        cwd: project,
        systemPrompt: 'Human input',
        origin: input.inputId,
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
      })

      expect((yield* lateInsert.pipe(Effect.flip)).operation).toBe('create')

      expect(
        (yield* creation
          .placeAgent(target, { ...input, text: 'Replace' }, 'Client review')
          .pipe(Effect.flip)).reason,
      ).toBe('InvalidInput')

      yield* creation.placeAgent(target, input, 'Client review')

      expect(Option.getOrThrow(yield* threads.find(target)).cwd).toBe(path)
      expect(yield* fs.readDirectory(root)).toEqual([reserved.allocation])
      expect(yield* git(project, ['worktree', 'list', '--porcelain'])).not.toContain('locked')
      expect(provider.requests).toEqual([])
    }),
  )
})

test('refuses to switch a branch or take over an existing startup identity', async () => {
  await run(
    Effect.gen(function* () {
      const { creation, request, threads, project, archive } = yield* placement()
      const input = { ...request, checkout: { _tag: 'Current' } as const }

      if (!creation.placeAgent) {
        return yield* Effect.die('Expected internal placement')
      }

      const place = creation.placeAgent

      yield* git(project, ['branch', 'feature'])

      expect(
        (yield* place(
          target,
          { ...input, checkout: { _tag: 'Branch', branch: 'feature' } },
          'Review',
        ).pipe(Effect.flip)).reason,
      ).toBe('InvalidInput')

      expect(yield* git(project, ['branch', '--show-current'])).toBe('main')

      yield* threads.starts.reserve(input)

      expect((yield* place(target, input, 'Review').pipe(Effect.flip)).reason).toBe('InvalidInput')

      const other = { ...input, inputId: InputId.make('agent') }

      yield* place(target, other, 'Review')

      expect(
        (yield* place(ThreadId.make('another'), other, 'Review').pipe(Effect.flip)).reason,
      ).toBe('InvalidInput')

      expect(Option.getOrThrow(yield* threads.find(target)).cwd).toBe(project)

      yield* archive.archive(target)

      expect((yield* place(target, other, 'Review').pipe(Effect.flip)).reason).toBe('Archived')
    }),
  )
})
