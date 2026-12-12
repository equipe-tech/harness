import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { RunId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Exit, Fiber, Option, Stream } from 'effect'

import {
  assistantText,
  exec,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { branchExists, git, localBranches, readCheckout } from './git-checkout.ts'
import { makeRenameBranch } from './rename-branch.ts'
import { run } from './scenario.test-utils.ts'
import { commit, placement, waitingForName } from './worktree-placement.fixture.ts'

test('rejects a tag-only base and rechecks the local base before placement without naming', async () => {
  await run(
    Effect.gen(function* () {
      const prompts: Array<string> = []

      const { project, request, creation } = yield* placement({
        suggest: (_cwd, { text }) => {
          prompts.push(text)

          return Effect.succeed('fix/login')
        },
        beforeCheckout: (cwd) =>
          git(cwd, ['branch', '-D', 'selected']).pipe(Effect.orDie, Effect.asVoid),
      })

      yield* git(project, ['tag', 'selected'])

      const create = creation.create(request).pipe(Effect.flip)

      expect((yield* create).reason).toBe('InvalidSettings')
      expect(prompts).toEqual([])

      yield* git(project, ['branch', 'selected'])

      expect((yield* create).reason).toBe('InvalidSettings')
      expect(prompts).toEqual([])
      expect(yield* localBranches(project)).toEqual(['main'])
    }),
  )
})

const pendingSuggestion = waitingForName()

test('skips a late suggestion when a command outlives the first run', async () => {
  await run(
    Effect.gen(function* () {
      const provider = scriptedProvider([
        () =>
          Stream.make(
            exec(
              'switch',
              'await tools.exec_command({ shell: "/bin/sh", login: false, cmd: "read go && git switch -c fix/manual", stream_stdin: true, yield_time_ms: 0 })',
            ),
            responseEnded('ToolUse'),
          ),
        () => Stream.make(assistantText('Waiting for input.'), responseEnded()),
      ])

      const { outputs, finish, id, path, execution, threads } = yield* waitingForName(provider)

      expect(outputs).toContainEqual(
        expect.objectContaining({
          _tag: 'EventAppended',
          event: expect.objectContaining({ _tag: 'CommandSessionOpened' }),
        }),
      )

      const inbox = yield* execution.changes.subscribe(id)

      yield* finish('fix/late')

      inbox.wake('Text')

      expect(yield* inbox.take).not.toContain('Branch')
      expect((yield* readCheckout(path)).branch).toBe('harness/f7a313785dd5')

      expect(Option.getOrThrow(yield* threads.branches.find(path)).branch).toBe(
        'harness/f7a313785dd5',
      )

      yield* execution.closeCommandSessions([id])

      expect(yield* execution.withIdleCheckout(path, Effect.succeed('idle'))).toEqual(
        Option.some('idle'),
      )
    }),
  )
})

test('submits the first input once before naming and refines only the branch after a collision', async () => {
  await run(
    Effect.gen(function* () {
      const scenario = yield* pendingSuggestion
      const { id, project, path, threads, execution } = scenario

      expect(scenario.concurrent).toBe(id)
      expect(scenario.receipts).toEqual(['InputQueued'])
      expect(yield* scenario.create).toBe(id)
      expect(scenario.provider.requests.map(({ threadId }) => threadId)).toEqual([id])
      expect(yield* git(project, ['worktree', 'list', '--porcelain'])).not.toContain('fix-login')
      expect((yield* readCheckout(path)).branch).toBe('harness/f7a313785dd5')

      yield* scenario.reclaim.exclusive(git(project, ['branch', 'fix/recovery']))

      const inbox = yield* execution.changes.subscribe(id)

      yield* scenario.finish('fix/recovery')

      expect(scenario.prompts).toEqual([
        [
          project,
          { kind: 'branch', cwd: project, text: 'Fix login', model: 'stub', account: 'work' },
        ],
      ])

      expect((yield* readCheckout(path)).branch).toBe('fix/recovery-2')
      expect(Option.getOrThrow(yield* threads.branches.find(path)).branch).toBe('fix/recovery-2')

      expect((yield* localBranches(project)).toSorted()).toEqual([
        'fix/recovery',
        'fix/recovery-2',
        'main',
      ])

      expect(yield* inbox.take).toContain('Branch')
    }),
  )
})

test('names an accepted creation once even when its caller disconnects before the receipt', async () => {
  await run(
    Effect.gen(function* () {
      const running = yield* Deferred.make<void>()
      const proceed = yield* Deferred.make<void>()
      const named = yield* Deferred.make<void>()
      const prompts: Array<string> = []

      const { creation, request, execution, threads } = yield* placement({
        beforeRun: Deferred.succeed(running, undefined).pipe(
          Effect.andThen(Deferred.await(proceed)),
        ),
        suggest: (_project, { text }) => {
          prompts.push(text)

          return Deferred.succeed(named, undefined).pipe(Effect.as(null))
        },
      })

      const create = creation.create({
        ...request,
        checkout: { ...request.checkout, base: 'main' },
      })

      const caller = yield* Effect.forkChild(create)

      yield* Deferred.await(running)

      yield* Fiber.interrupt(caller)

      expect(Exit.hasInterrupts(yield* Fiber.await(caller))).toBe(true)

      expect(prompts).toEqual([])

      yield* Deferred.succeed(proceed, undefined)

      const id = Option.getOrThrow(yield* threads.createdBy(request.inputId))

      yield* Stream.runDrain(execution.follow({ id, after: 0, resume: false }))

      yield* Deferred.await(named)

      expect(yield* create).toBe(id)
      expect(prompts).toEqual(['Fix login'])
    }),
  )
})

test('wakes every thread on the renamed checkout but not a different checkout', async () => {
  await run(
    Effect.gen(function* () {
      const { id, threads, execution, path, project, finish, fs } = yield* pendingSuggestion

      const create = (cwd: string) =>
        threads.create({
          cwd,
          project,
          systemPrompt: '',
          model: 'stub',
          thinking: 'low',
          speed: 'standard',
        })

      const shared = yield* create(path)
      const physical = yield* create(yield* fs.realPath(path))
      const separate = yield* create(project)
      const owner = yield* execution.changes.subscribe(id)
      const reused = yield* execution.changes.subscribe(shared)
      const canonical = yield* execution.changes.subscribe(physical)
      const unrelated = yield* execution.changes.subscribe(separate)

      yield* finish('fix/shared')

      for (const inbox of [owner, reused, canonical, unrelated]) {
        inbox.wake('Text')
      }

      expect(yield* owner.take).toContain('Branch')
      expect(yield* reused.take).toContain('Branch')
      expect(yield* canonical.take).toContain('Branch')
      expect(yield* unrelated.take).not.toContain('Branch')
    }),
  )
})

test('fits the numeric suffix before checking long suggestion collisions', async () => {
  await run(
    Effect.gen(function* () {
      const { project, path, finish } = yield* pendingSuggestion

      yield* git(project, ['branch', 'fix/123456789012345678901234567890123-ab'])

      yield* git(project, ['branch', 'fix/123456789012345678901234567890123-2'])

      yield* finish('fix/123456789012345678901234567890123-ab')

      expect((yield* readCheckout(path)).branch).toBe('fix/123456789012345678901234567890123-3')
    }),
  )
})

test('does not replace a coordinator rename with a late suggestion', async () => {
  await run(
    Effect.gen(function* () {
      const { threads, reclaim, path, id, finish } = yield* pendingSuggestion
      const tool = makeRenameBranch(threads, reclaim)
      const call = yield* tool.prepare({ name: 'fix/coordinator' })

      yield* call.run({
        threadId: id,
        workingDirectory: path,
        runId: RunId.make('run'),
        toolCallId: ToolCallId.make('rename'),
      })

      yield* finish('fix/late')

      expect((yield* readCheckout(path)).branch).toBe('fix/coordinator')
      expect(Option.getOrThrow(yield* threads.branches.find(path)).branch).toBe('fix/coordinator')
    }),
  )
})

test('leaves an archived owner’s dirty worktree alone when naming finishes', async () => {
  await run(
    Effect.gen(function* () {
      const { id, fs, path, archive, finish, threads } = yield* pendingSuggestion

      yield* fs.writeFileString(join(path, 'draft'), 'unfinished')

      expect(yield* archive.archive(id)).toMatchObject({
        _tag: 'Kept',
        reason: 'UncommittedChanges',
      })

      yield* finish('fix/late')

      expect((yield* readCheckout(path)).branch).toBe('harness/f7a313785dd5')

      expect(Option.getOrThrow(yield* threads.branches.find(path)).branch).toBe(
        'harness/f7a313785dd5',
      )
    }),
  )
})

test.each([null, 'invalid', 'feat/recovery', 'fix/published'])(
  'keeps the provisional branch when the suggestion %j is unusable',
  async (name) => {
    await run(
      Effect.gen(function* () {
        const { project, path, finish } = yield* pendingSuggestion

        yield* git(project, ['branch', 'feat'])

        yield* git(project, ['update-ref', 'refs/remotes/origin/fix/published', 'HEAD'])

        yield* finish(name)

        expect((yield* readCheckout(path)).branch).toBe('harness/f7a313785dd5')
      }),
    )
  },
)

test('interrupts pending branch naming when the creation layer closes', async () => {
  await run(
    Effect.gen(function* () {
      const { interrupted } = yield* Effect.scoped(pendingSuggestion)

      expect(yield* Deferred.isDone(interrupted)).toBe(true)
    }),
  )
})

test('releases the exact name and path for retry after unreadable project instructions', async () => {
  await run(
    Effect.gen(function* () {
      const prompts: Array<string> = []

      const { fs, creation, request, project, root, execution } = yield* placement({
        suggest: (_project, { text }) => {
          prompts.push(text)

          return Effect.succeed('fix/other')
        },
      })

      const checkout = { ...request.checkout, base: 'main', name: 'Fix/Login' }

      yield* fs.makeDirectory(join(project, 'AGENTS.md'))

      yield* fs.writeFileString(join(project, 'AGENTS.md', 'tracked'), '')

      yield* git(project, ['add', 'AGENTS.md'])

      yield* git(project, [...commit, '-m', 'Unreadable instructions'])

      const create = creation.create({ ...request, checkout })

      expect((yield* create.pipe(Effect.flip)).reason).toBe('InvalidSettings')
      expect(yield* fs.readDirectory(root)).toEqual([])
      expect(yield* localBranches(project)).toEqual(['main'])

      yield* git(project, ['rm', '-r', 'AGENTS.md'])

      yield* git(project, [...commit, '-m', 'Remove invalid instructions'])

      const id = yield* create

      yield* Stream.runDrain(execution.follow({ id, after: 0, resume: false }))

      expect(prompts).toEqual([])

      expect(yield* git(join(root, 'fix-login'), ['symbolic-ref', 'HEAD'])).toBe(
        'refs/heads/Fix/Login',
      )
    }),
  )
})

const pausedPlacement = Effect.gen(function* () {
  const entered = yield* Deferred.make<string>()

  const scenario = yield* placement({
    beforeInstructions: (cwd) => Deferred.succeed(entered, cwd).pipe(Effect.andThen(Effect.never)),
  })

  const { request, creation } = scenario
  const ref = 'refs/heads/Fix/Login'
  const checkout = { ...request.checkout, base: 'main', name: 'Fix/Login' }
  const fiber = yield* creation.create({ ...request, checkout }).pipe(Effect.forkChild)

  const path = yield* Deferred.await(entered)

  return { ...scenario, path, ref, interrupt: Fiber.interrupt(fiber) }
})

test('interruption before catalog ownership releases the allocation', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, path, project, interrupt } = yield* pausedPlacement

      yield* interrupt

      expect(yield* fs.exists(path)).toBe(false)
      expect(yield* localBranches(project)).toEqual(['main'])
    }),
  )
})

test('interruption preserves a new catalog owner of the allocated path', async () => {
  await run(
    Effect.gen(function* () {
      const { threads, path, project, interrupt, ref } = yield* pausedPlacement

      yield* threads.create({
        cwd: path,
        project,
        systemPrompt: '',
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
      })

      yield* interrupt

      expect(yield* git(path, ['symbolic-ref', 'HEAD'])).toBe(ref)
      expect(yield* git(project, ['worktree', 'list', '--porcelain'])).not.toContain('locked')
    }),
  )
})

test('rollback keeps even ignored files in the allocated checkout', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, path, project, interrupt } = yield* pausedPlacement

      yield* fs.writeFileString(join(project, '.git', 'info', 'exclude'), 'notes.local\n')

      yield* fs.writeFileString(join(path, 'notes.local'), 'Keep these notes')

      yield* interrupt

      expect(yield* fs.readFileString(join(path, 'notes.local'))).toBe('Keep these notes')
      expect(yield* branchExists(project, 'Fix/Login')).toBe(true)
    }),
  )
})

test('rollback preserves a new commit on the allocated branch', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, path, project, ref, interrupt } = yield* pausedPlacement

      yield* git(path, [...commit, '--allow-empty', '-m', 'Keep this commit'])

      yield* interrupt

      expect(yield* fs.exists(path)).toBe(true)
      expect(yield* git(project, ['log', '-1', '--format=%s', ref])).toBe('Keep this commit')
    }),
  )
})

test('rollback leaves a replacement ref alone even at the original commit', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, path, project, ref, interrupt } = yield* pausedPlacement

      yield* git(project, ['update-ref', '-d', ref])

      yield* git(project, ['update-ref', '-m', 'replacement', ref, 'main'])

      yield* interrupt

      expect(yield* fs.exists(path)).toBe(true)
      expect(yield* git(project, ['reflog', 'show', '-1', '--format=%gs', ref])).toBe('replacement')
    }),
  )
})

test('rollback leaves a moved checkout and the replacement at its old path alone', async () => {
  await run(
    Effect.gen(function* () {
      const { path, project, ref, root, interrupt } = yield* pausedPlacement
      const moved = join(root, 'moved')

      yield* git(project, ['worktree', 'unlock', path])

      yield* git(project, ['worktree', 'move', path, moved])

      yield* git(project, [
        'worktree',
        'add',
        '--detach',
        '--lock',
        '--reason',
        'personal',
        path,
        'main',
      ])

      yield* interrupt

      expect(yield* git(moved, ['symbolic-ref', 'HEAD'])).toBe(ref)
      expect(yield* git(project, ['worktree', 'list', '--porcelain'])).toContain('locked personal')
    }),
  )
})
