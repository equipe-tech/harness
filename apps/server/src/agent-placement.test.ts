import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import { threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Fiber, Layer, Option } from 'effect'

import { git, localBranches } from './git-checkout.ts'
import { pollUntil, run } from './scenario.test-utils.ts'
import { ThreadCreation, threadCreationLayer } from './thread-creation.ts'
import { ThreadExecution } from './thread-execution.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'
import { commit, placement } from './worktree-placement.fixture.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'

const target = ThreadId.make('recipient')

const agentPlacement = Effect.fnUntraced(function* (options?: Parameters<typeof placement>[0]) {
  const scenario = yield* placement(options)
  const { database, request, project } = scenario
  const policy = makeCoordination(database)

  yield* policy.set({ project, change: { _tag: 'Grant', field: 'enabled', checked: true } })

  return {
    ...scenario,
    policy,
    input: { ...request, checkout: { ...request.checkout, base: 'main' } },
  }
})

const restart = ({
  database,
  provider,
  project,
  root,
  execution,
  reclaim,
}: Pick<
  Effect.Success<ReturnType<typeof placement>>,
  'database' | 'provider' | 'project' | 'root' | 'execution' | 'reclaim'
>) =>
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

      const scenario = yield* agentPlacement({
        beforeInstructions: () =>
          Deferred.succeed(inside, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
      })

      const { creation, threads, request, database, project, provider, fs, source } = scenario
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

      const place = creation.placeAgent(target, input, 'Client review', source)
      const first = yield* Effect.forkChild(place)

      yield* Deferred.await(inside)

      const retry = yield* Effect.forkChild(place, { startImmediately: true })

      expect((yield* creation.create(input).pipe(Effect.flip)).reason).toBe('InvalidInput')
      expect(yield* threads.starts.unfinished).toEqual([])

      yield* scenario.policy.group({
        action: 'create',
        project,
        threads: [source],
        name: 'API',
        icon: 'fileCode',
      })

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
        group: { name: 'API', icon: 'fileCode' },
        timeline: [],
      })

      expect(Option.getOrThrow(yield* threads.branches.find(saved.cwd)).owner).toBe(target)

      yield* threads.organization.rename(target, 'Keep this title')

      const reopened = yield* restart(scenario)

      if (!reopened.placeAgent) {
        return yield* Effect.die('Expected internal placement')
      }

      const replay = reopened.placeAgent(target, input, 'Client review', source)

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
      const scenario = yield* agentPlacement()
      const { project, input, threads, root, fs, provider, source } = scenario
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
          .placeAgent(target, { ...input, text: 'Replace' }, 'Client review', source)
          .pipe(Effect.flip)).reason,
      ).toBe('InvalidInput')

      yield* creation.placeAgent(target, input, 'Client review', source)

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
      const { creation, request, threads, project, archive, source } = yield* agentPlacement()
      const input = { ...request, checkout: { _tag: 'Current' } as const }

      if (!creation.placeAgent) {
        return yield* Effect.die('Expected internal placement')
      }

      const place = creation.placeAgent

      expect(
        (yield* place(target, { ...input, group: 'user-group' }, 'Review', source).pipe(
          Effect.flip,
        )).reason,
      ).toBe('InvalidInput')

      yield* git(project, ['branch', 'feature'])

      expect(
        (yield* place(
          target,
          { ...input, checkout: { _tag: 'Branch', branch: 'feature' } },
          'Review',
          source,
        ).pipe(Effect.flip)).reason,
      ).toBe('InvalidInput')

      expect(yield* git(project, ['branch', '--show-current'])).toBe('main')

      yield* threads.starts.reserve(input)

      expect((yield* place(target, input, 'Review', source).pipe(Effect.flip)).reason).toBe(
        'InvalidInput',
      )

      const other = { ...input, inputId: InputId.make('agent') }

      yield* place(target, other, 'Review', source)

      expect(
        (yield* place(ThreadId.make('another'), other, 'Review', source).pipe(Effect.flip)).reason,
      ).toBe('InvalidInput')

      expect(Option.getOrThrow(yield* threads.find(target)).cwd).toBe(project)

      yield* archive.archive(target)

      expect((yield* place(target, other, 'Review', source).pipe(Effect.flip)).reason).toBe(
        'Archived',
      )
    }),
  )
})

test('rolls back the thread and releases the provisional checkout when starts are disabled during setup', () =>
  run(
    Effect.gen(function* () {
      const inside = yield* Deferred.make<void>()
      const proceed = yield* Deferred.make<void>()

      const { project, policy, creation, source, input, fs, threads, root } = yield* agentPlacement(
        {
          beforeInstructions: () =>
            Deferred.succeed(inside, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
        },
      )

      if (!creation.placeAgent) {
        return yield* Effect.die('Expected internal placement')
      }

      const placing = yield* Effect.forkChild(creation.placeAgent(target, input, 'Review', source))

      yield* Deferred.await(inside)

      yield* policy.set({ project, change: { _tag: 'Grant', field: 'enabled', checked: false } })

      yield* Deferred.succeed(proceed, undefined)

      expect((yield* Effect.flip(Fiber.join(placing))).reason).toBe('Unauthorized')
      expect(yield* threads.find(target)).toEqual(Option.none())
      expect((yield* policy.get(project)).starts).toEqual([])
      expect(yield* fs.readDirectory(root)).toEqual([])
      expect(yield* localBranches(project)).toEqual(['main'])
    }),
  ))

test('rejects a revoked start before repairing a missing saved checkout', () =>
  run(
    Effect.gen(function* () {
      const scenario = yield* agentPlacement()
      const { creation, project, policy, threads, source, input, fs, root, reclaim } = scenario

      yield* fs.remove(root)

      yield* fs.makeDirectory(root)

      if (!creation.placeAgent) {
        return yield* Effect.die('Expected internal placement')
      }

      yield* creation.placeAgent(target, input, 'Review', source)

      const saved = Option.getOrThrow(yield* threads.find(target))

      expect((yield* policy.get(project)).starts).toEqual([{ source, target }])

      yield* git(project, ['worktree', 'remove', saved.cwd])

      expect((yield* reclaim.recovery.inspect({ ...saved, id: target })).failure).toBe(
        'WorktreeMissing',
      )

      yield* policy.set({ project, change: { _tag: 'RevokeStart', source, target } })

      const reopened = yield* restart(scenario)

      if (!reopened.placeAgent) {
        return yield* Effect.die('Expected internal placement')
      }

      const retry = reopened.placeAgent(target, input, 'Review', source)

      expect((yield* Effect.flip(retry)).reason).toBe('Unauthorized')
      expect(yield* fs.exists(saved.cwd)).toBe(false)
      expect((yield* policy.get(project)).starts).toEqual([])
    }),
  ))

const reservation = Effect.fnUntraced(function* () {
  const scenario = yield* agentPlacement()
  const { input, project, threads, root } = scenario
  const request = { ...input, checkout: { ...input.checkout, name: 'client' } }
  const reserved = yield* threads.starts.reserveAgent(target, request)

  if (reserved._tag !== 'Start') {
    return yield* Effect.die('Expected a new reservation')
  }

  const { allocation } = reserved
  const path = join(root, allocation)
  const token = 'harness-placement-' + allocation
  const head = yield* git(project, ['rev-parse', 'HEAD'])

  yield* git(project, ['update-ref', '--create-reflog', '-m', token, 'refs/heads/client', head, ''])

  return { ...scenario, allocation, path, token, request }
})

const commitPlacement = Effect.fnUntraced(function* (
  {
    threads,
    project,
    request,
    allocation,
    path,
    source,
  }: Effect.Success<ReturnType<typeof reservation>>,
  reason: string,
) {
  yield* git(project, ['worktree', 'add', '--lock', '--reason', reason, path, 'client'])

  yield* threads.create({
    cwd: path,
    project,
    systemPrompt: 'Review',
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
    startId: target,
    origin: request.inputId,
    agent: { source, allocation, title: 'Review' },
  })
})

const locks = (project: string) =>
  Effect.map(git(project, ['worktree', 'list', '--porcelain']), (list) =>
    list.split('\n').filter((line) => line.startsWith('locked')),
  )

const reservedBranch = Effect.fnUntraced(function* () {
  const scenario = yield* reservation()
  const creation = yield* restart(scenario)

  if (!creation.placeAgent) {
    return yield* Effect.die('Expected internal placement')
  }

  const replay = creation.placeAgent(target, scenario.request, 'Review', scenario.source)

  return { ...scenario, replay }
})

test('resumes a named branch created before Git registered its reserved worktree', () =>
  run(
    Effect.gen(function* () {
      const { threads, replay, path, project } = yield* reservedBranch()

      yield* replay

      expect(Option.getOrThrow(yield* threads.find(target)).cwd).toBe(path)
      expect(yield* git(path, ['branch', '--show-current'])).toBe('client')
      expect(yield* git(project, ['worktree', 'list', '--porcelain'])).not.toContain('locked')
    }),
  ))

test('does not adopt a replacement branch at the same commit without the reservation token', () =>
  run(
    Effect.gen(function* () {
      const { project, threads, replay, fs, path } = yield* reservedBranch()

      yield* git(project, ['branch', '-D', 'client'])

      yield* git(project, ['branch', 'client'])

      expect((yield* Effect.flip(replay)).reason).toBe('BranchNameConflict')
      expect(yield* threads.find(target)).toEqual(Option.none())
      expect(yield* fs.exists(path)).toBe(false)
      expect((yield* localBranches(project)).toSorted()).toEqual(['client', 'main'])
    }),
  ))

test.each([
  { owner: 'placement', expected: [] },
  { owner: 'user', expected: ['locked user'] },
])('replays catalog placement with a $owner lock', ({ owner, expected }) =>
  run(
    Effect.gen(function* () {
      const scenario = yield* reservedBranch()
      const { threads, project, request, token, replay } = scenario

      yield* commitPlacement(scenario, owner === 'placement' ? token : 'user')

      yield* replay

      expect(yield* locks(project)).toEqual([...expected])

      expect(yield* threads.starts.reserveAgent(target, request)).toEqual({
        _tag: 'Saved',
        allocation: null,
      })
    }),
  ),
)

test.each([
  { closed: 'revoked', owner: 'placement', expected: [] },
  { closed: 'archived', owner: 'placement', expected: [] },
  { closed: 'revoked', owner: 'user', expected: ['locked user'] },
])('startup settles the $owner lock when the recipient is $closed without placing it', (scene) =>
  run(
    Effect.gen(function* () {
      const scenario = yield* reservation()
      const { threads, project, policy, request, token, source, path } = scenario

      yield* commitPlacement(scenario, scene.owner === 'placement' ? token : 'user')

      yield* git(path, ['switch', '-c', 'moved'])

      if (scene.closed === 'archived') {
        yield* threads.archives.archive(target, 1)
      } else {
        yield* policy.set({ project, change: { _tag: 'RevokeStart', source, target } })
      }

      expect(yield* locks(project)).toHaveLength(1)

      yield* restart(scenario)

      yield* pollUntil(
        threads.starts.reserveAgent(target, request),
        (start) => start._tag === 'Saved' && start.allocation === null,
      )

      expect(yield* locks(project)).toEqual([...scene.expected])
      expect(yield* git(path, ['branch', '--show-current'])).toBe('moved')
    }),
  ),
)
