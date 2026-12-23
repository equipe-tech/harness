import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { Checkout } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Option, Stream } from 'effect'

import { git, switchBranch } from './git-checkout.ts'
import { run, serve } from './scenario.test-utils.ts'
import { ThreadCreation, threadCreationLayer } from './thread-creation.ts'
import { ThreadExecution } from './thread-execution.ts'
import { watchThread } from './thread-watch.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'
import { commit, placement } from './worktree-placement.fixture.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'

const placed = Effect.fnUntraced(function* (
  scenario: Effect.Success<ReturnType<typeof placement>>,
  checkout: Checkout,
  cwd = scenario.project,
) {
  const { database, project, root, threads, provider, reclaim } = scenario
  const request = { ...scenario.request, checkout, background: true as const }
  const reserved = yield* threads.starts.reserve(request)

  if (reserved._tag !== 'Start') {
    return yield* Effect.die('Expected a new reservation')
  }

  const { id } = reserved
  const { inputId, text, model, thinking, speed } = request

  yield* threads.create({
    startId: id,
    origin: inputId,
    cwd,
    project: cwd === project ? undefined : project,
    systemPrompt: 'Saved instructions',
    model,
    thinking,
    speed,
  })

  const restart = Effect.gen(function* () {
    const execution = yield* serve(database, provider)
    const reader = yield* WorkspaceReader.pipe(Effect.provide(localWorkspace(database)))

    const services = yield* Layer.build(
      threadCreationLayer(
        () => provider.layer,
        () => root,
        project,
      ).pipe(
        Layer.provide([
          Layer.succeed(ThreadCatalog, threads),
          Layer.succeed(WorktreeReclaim, reclaim),
          Layer.succeed(ThreadExecution, execution),
        ]),
      ),
    )

    const settled = Effect.gen(function* () {
      yield* watchThread(reader, execution, id).pipe(
        Stream.filter(
          (frame) =>
            frame._tag === 'Detail' && (!frame.thread.starting || frame.thread.status === 'Failed'),
        ),
        Stream.runHead,
      )

      yield* Stream.runDrain(execution.follow({ id, after: 0, resume: false }))

      return yield* reader.GetThread({ id })
    })

    return { settled, retry: Context.get(services, ThreadCreation).create(request), execution }
  })

  return { id, input: { id, inputId, text }, restart }
})

const selectedBranch = { _tag: 'Branch', branch: 'main' } as const

test('retries a named startup only at the verified detached repair head', async () => {
  await run(
    Effect.gen(function* () {
      const scenario = yield* placement()
      const { project, root, provider, fs, threads, reclaim } = scenario
      const path = join(root, 'selected')
      const checkout = { _tag: 'NewWorktree', base: 'main', name: 'selected' } as const

      yield* fs.remove(root)

      yield* fs.makeDirectory(root)

      yield* git(project, ['worktree', 'add', '-b', 'selected', path])

      const { id, restart } = yield* placed(scenario, checkout, path)
      const thread = { ...Option.getOrThrow(yield* threads.find(id)), id }
      const head = yield* git(path, ['rev-parse', 'HEAD'])

      yield* threads.storage.remember({ project, path, head, branch: 'selected' })

      yield* git(project, ['worktree', 'remove', path])

      const { settled, retry } = yield* restart

      expect((yield* settled).startup?.failure).toBe('InvalidSettings')

      const { revision } = yield* reclaim.recovery.inspect(thread)

      yield* reclaim.recovery.repair(thread, { id, revision, action: { _tag: 'Commit' } })

      yield* git(path, [...commit, '--allow-empty', '-m', 'Unreviewed'])

      yield* retry

      expect((yield* settled).startup?.failure).toBe('InvalidSettings')
      expect(provider.requests).toEqual([])

      yield* git(path, ['switch', '--detach', head])

      expect(yield* retry).toBe(id)
      expect(yield* settled).toMatchObject({ id, cwd: path, status: 'Done' })
      expect(provider.requests.map(({ threadId }) => threadId)).toEqual([id])
    }),
  )
})

test('exposes the accepted prompt after restart without running it again on a changed branch', async () => {
  await run(
    Effect.gen(function* () {
      const scenario = yield* placement()
      const { project, execution, provider } = scenario
      const { id, input, restart } = yield* placed(scenario, selectedBranch)

      yield* execution.submit(input)

      yield* Stream.runDrain(execution.follow({ id, after: 0, resume: false }))

      yield* git(project, ['switch', '-c', 'other'])

      const { settled } = yield* restart
      const detail = yield* settled

      expect(detail).toMatchObject({ id, branch: 'other', status: 'Done' })
      expect(detail.startup).toBeUndefined()

      expect(
        detail.timeline.filter((entry) => entry._tag === 'Message' && entry.role === 'User'),
      ).toMatchObject([{ inputId: 'new-worktree', text: 'Fix login' }])

      expect(provider.requests.map(({ threadId }) => threadId)).toEqual([id])
    }),
  )
})

test('keeps a queued prompt retryable until its selected branch is checked out again', async () => {
  await run(
    Effect.gen(function* () {
      const scenario = yield* placement()
      const { project, database, provider } = scenario
      const { id, input, restart } = yield* placed(scenario, selectedBranch)

      yield* Effect.flatMap(ThreadStore, (store) =>
        store.append(id, {
          _tag: 'InputQueued',
          inputId: input.inputId,
          text: input.text,
          delivery: 'Interrupt',
          mentions: [],
          attachments: [],
        }),
      ).pipe(Effect.provide(ThreadStore.sqlite(database)))

      yield* git(project, ['switch', '-c', 'other'])

      const { settled, retry, execution } = yield* restart

      expect(yield* settled).toMatchObject({
        id,
        status: 'Failed',
        startup: { failure: 'InvalidSettings', request: { checkout: selectedBranch } },
      })

      const duringSwitch = yield* execution.checkout
        .reserveSwitch(project, scenario.threads)
        .pipe(Effect.andThen(retry), Effect.andThen(settled), Effect.scoped)

      expect(duringSwitch.startup?.failure).toBe('Busy')
      expect(provider.requests).toEqual([])

      yield* switchBranch(project, 'main')

      expect(yield* retry).toBe(id)
      expect(yield* settled).toMatchObject({ id, branch: 'main', status: 'Done' })
      expect(provider.requests.map(({ threadId }) => threadId)).toEqual([id])
    }),
  )
})

test('rejects a foreign repository at a still registered worktree path and retries in the original', async () => {
  await run(
    Effect.gen(function* () {
      const scenario = yield* placement()
      const { project, root, provider, fs } = scenario
      const path = join(root, 'selected')
      const backup = join(root, 'backup')

      yield* git(project, ['worktree', 'add', '-b', 'selected', path])

      const { id, restart } = yield* placed(scenario, { _tag: 'Worktree', path }, path)

      yield* fs.rename(path, backup)

      yield* git(project, ['init', '--quiet', path])

      const { settled, retry } = yield* restart

      expect(yield* settled).toMatchObject({
        id,
        status: 'Failed',
        startup: { failure: 'NotFound' },
      })

      expect(provider.requests).toEqual([])

      yield* fs.remove(path, { recursive: true })

      yield* fs.rename(backup, path)

      expect(yield* retry).toBe(id)
      expect(yield* settled).toMatchObject({ id, cwd: path, status: 'Done' })
      expect(provider.requests.map(({ threadId }) => threadId)).toEqual([id])
    }),
  )
})

test('resumes a thread on an existing branch worktree only while it holds that branch', async () => {
  await run(
    Effect.gen(function* () {
      const scenario = yield* placement()
      const { project, root, provider } = scenario
      const path = join(root, 'selected')

      yield* git(project, ['worktree', 'add', '-b', 'selected', path])

      const checkout = { _tag: 'BranchWorktree', branch: 'selected' } as const
      const { id, restart } = yield* placed(scenario, checkout, path)

      yield* git(path, ['switch', '-c', 'other'])

      const { settled, retry } = yield* restart

      expect(yield* settled).toMatchObject({
        id,
        status: 'Failed',
        startup: { failure: 'InvalidSettings' },
      })

      expect(provider.requests).toEqual([])

      yield* git(path, ['switch', 'selected'])

      expect(yield* retry).toBe(id)
      expect(yield* settled).toMatchObject({ id, cwd: path, status: 'Done' })
      expect(provider.requests.map(({ threadId }) => threadId)).toEqual([id])
    }),
  )
})

test('refuses to resume a new worktree redirected to another linked checkout', async () => {
  await run(
    Effect.gen(function* () {
      const scenario = yield* placement()
      const { project, root, provider, fs } = scenario
      const path = join(root, 'selected')
      const other = join(root, 'other')

      yield* git(project, ['worktree', 'add', '-b', 'selected', path])

      const { id, restart } = yield* placed(scenario, { _tag: 'NewWorktree', base: 'main' }, path)

      yield* git(project, ['worktree', 'move', path, other])

      yield* fs.symlink(other, path)

      const { settled } = yield* restart

      expect(yield* settled).toMatchObject({
        id,
        status: 'Failed',
        startup: { failure: 'NotFound' },
      })

      expect(provider.requests).toEqual([])
    }),
  )
})
