import { expect, test } from 'bun:test'

import { retiredModel } from '@harness/agent-loop/model-provider'
import type { ThreadFrame } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Fiber, Layer, Option, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  stubModel,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { git, localBranches } from './git-checkout.ts'
import { run } from './scenario.test-utils.ts'
import { ThreadDeletion, threadDeletionLayer } from './thread-deletion.ts'
import { ThreadExecution } from './thread-execution.ts'
import { watchThread } from './thread-watch.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'
import { placement, restart } from './worktree-placement.fixture.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'

const startedSteps = (frame: ThreadFrame | undefined) =>
  frame?._tag === 'Detail'
    ? frame.thread.startup?.progress?.steps.map(({ step }) => step)
    : undefined

test('current checkout starts can overlap but a waiting worktree change takes priority', async () => {
  await run(
    Effect.gen(function* () {
      const inside = yield* Deferred.make<void>()
      const proceed = yield* Deferred.make<void>()

      const { creation, request, reclaim, execution } = yield* placement({
        beforeCheckout: () =>
          Deferred.succeed(inside, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
      })

      const first = yield* creation
        .create({ ...request, checkout: { _tag: 'Current' } })
        .pipe(Effect.forkChild())

      yield* Deferred.await(inside)

      const order: Array<string> = []
      const enter = (name: string) => Effect.sync(() => order.push(name))

      const second = yield* reclaim
        .shared(enter('second').pipe(Effect.andThen(Effect.never)))
        .pipe(Effect.forkChild({ startImmediately: true }))

      const overflow = yield* reclaim
        .shared(enter('overflow'))
        .pipe(Effect.forkChild({ startImmediately: true }))

      expect(order).toEqual(['second'])

      yield* Fiber.interrupt(overflow)

      yield* Fiber.interrupt(second)

      const change = yield* reclaim
        .exclusive(enter('change'))
        .pipe(Effect.forkChild({ startImmediately: true }))

      const third = yield* reclaim
        .shared(enter('third'))
        .pipe(Effect.forkChild({ startImmediately: true }))

      expect(order).toEqual(['second'])

      yield* Deferred.succeed(proceed, undefined)

      const id = yield* Fiber.join(first)

      yield* Fiber.join(change)

      yield* Fiber.join(third)

      expect(order).toEqual(['second', 'change', 'third'])

      yield* Stream.runDrain(execution.follow({ id, after: 0, resume: false }))
    }),
  )
})

test('opens a saved chat before checkout and submits once after the caller scope closes', async () => {
  await run(
    Effect.gen(function* () {
      const placing = yield* Deferred.make<void>()
      const proceed = yield* Deferred.make<void>()
      const running = yield* Deferred.make<void>()
      const accept = yield* Deferred.make<void>()

      const { database, authority, request, creation, execution, project, threads, provider } =
        yield* placement({
          beforeCheckout: () =>
            Deferred.succeed(placing, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
          beforeRun: Deferred.succeed(running, undefined).pipe(
            Effect.andThen(Deferred.await(accept)),
          ),
        })

      const reader = yield* WorkspaceReader.pipe(
        Effect.provide(localWorkspace(database, authority)),
      )

      const input = {
        ...request,
        checkout: { ...request.checkout, base: 'main' },
        background: true as const,
      }

      const create = creation.create(input)
      const id = yield* Effect.scoped(create)

      yield* Deferred.await(placing)

      expect(yield* localBranches(project)).toEqual(['main'])

      expect(
        (yield* reader.readWorkspace()).threads.find((thread) => thread.id === id),
      ).toMatchObject({
        title: 'Fix login',
        starting: true,
        status: 'Running',
      })

      const detail = yield* reader.GetThread({ id })

      expect(detail.startup?.request).toEqual(input)
      expect(detail.cwd).toBeUndefined()

      expect(yield* reader.GetThreadSession({ id })).toEqual({
        id,
        model: input.model,
        thinking: input.thinking,
        speed: input.speed,
        imageInput: false,
        sequence: 0,
      })

      expect(yield* create).toBe(id)

      expect(
        (yield* creation.create({ ...input, text: 'Different' }).pipe(Effect.flip)).reason,
      ).toBe('InvalidInput')

      yield* Deferred.succeed(proceed, undefined)

      yield* Deferred.await(running)

      expect(
        (yield* reader.readWorkspace()).threads.filter((thread) => thread.id === id),
      ).toMatchObject([{ starting: true }])

      expect((yield* creation.ensureReady(id).pipe(Effect.flip)).reason).toBe('Busy')

      const frames = yield* watchThread(reader, execution, id).pipe(
        Stream.tap(() => Deferred.succeed(accept, undefined)),
        Stream.take(2),
        Stream.runCollect,
      )

      expect(frames).toMatchObject([
        { _tag: 'Detail', thread: { id, starting: true } },
        { _tag: 'Detail', thread: { id, branch: 'harness/f7a313785dd5' } },
      ])

      expect(startedSteps(frames[0])).toEqual(['Project', 'Checkout', 'Agent'])

      yield* Stream.runDrain(execution.follow({ id, after: 0, resume: false }))

      expect(yield* create).toBe(id)
      expect(yield* threads.createdBy(input.inputId)).toEqual(Option.some(id))
      expect(provider.requests.map(({ threadId }) => threadId)).toEqual([id])
      expect((yield* reader.GetThread({ id })).startup).toBeUndefined()
    }),
  )
})

test('keeps a failed checkout visible and retries the original input on the same thread', async () => {
  await run(
    Effect.gen(function* () {
      const { database, authority, request, creation, execution, project, provider } =
        yield* placement()

      const reader = yield* WorkspaceReader.pipe(
        Effect.provide(localWorkspace(database, authority)),
      )

      const create = creation.create({ ...request, background: true })
      const id = yield* create
      const changes = watchThread(reader, execution, id)

      const failed = yield* changes.pipe(
        Stream.filter((frame) => frame._tag === 'Detail' && frame.thread.status === 'Failed'),
        Stream.runHead,
      )

      expect(Option.getOrThrow(failed)).toMatchObject({
        thread: {
          id,
          startup: {
            failure: 'InvalidSettings',
            request: { text: 'Fix login' },
            progress: { steps: [{ step: 'Project' }], endedAt: expect.any(Number) },
          },
        },
      })

      expect(provider.requests).toEqual([])

      yield* git(project, ['branch', 'selected'])

      expect(yield* create).toBe(id)

      yield* changes.pipe(
        Stream.filter((frame) => frame._tag === 'Detail' && !frame.thread.starting),
        Stream.runHead,
      )

      yield* Stream.runDrain(execution.follow({ id, after: 0, resume: false }))

      expect(provider.requests.map(({ threadId }) => threadId)).toEqual([id])
    }),
  )
})

test('recovers a saved creation on startup and permits confirmed deletion after checkout fails', async () => {
  await run(
    Effect.gen(function* () {
      const scenario = yield* placement()
      const { database, authority, request, threads, provider, reclaim, execution } = scenario

      const reader = yield* WorkspaceReader.pipe(
        Effect.provide(localWorkspace(database, authority)),
      )

      const input = { ...request, background: true as const }
      const reserved = yield* threads.starts.reserve(input)

      if (reserved._tag !== 'Start') {
        return yield* Effect.die('Expected a new thread')
      }

      const { id } = reserved

      const services = Layer.mergeAll(
        Layer.succeed(ThreadCatalog, threads),
        Layer.succeed(WorktreeReclaim, reclaim),
        Layer.succeed(ThreadExecution, execution),
      )

      yield* restart(scenario)

      yield* watchThread(reader, execution, id).pipe(
        Stream.filter((frame) => frame._tag === 'Detail' && frame.thread.status === 'Failed'),
        Stream.runHead,
      )

      const deletion = yield* ThreadDeletion.pipe(
        Effect.provide(threadDeletionLayer(authority).pipe(Layer.provide(services))),
      )

      const impact = yield* deletion.impact(id)

      expect(impact.worktree).toBeNull()
      expect(execution.changes.startup.read(id)).toBeDefined()
      expect(yield* deletion.remove(id, impact)).toEqual({ _tag: 'None' })
      expect(execution.changes.startup.read(id)).toBeUndefined()
      expect((yield* reader.GetThread({ id }).pipe(Effect.flip)).reason).toBe('NotFound')
      expect(provider.requests).toEqual([])
    }),
  )
})

test('rejects a background reservation while the same input is being placed synchronously', async () => {
  await run(
    Effect.gen(function* () {
      const placing = yield* Deferred.make<void>()
      const proceed = yield* Deferred.make<void>()

      const { creation, request, provider, threads, execution } = yield* placement({
        beforeCheckout: () =>
          Deferred.succeed(placing, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
      })

      const input = { ...request, checkout: { _tag: 'Current' as const } }
      const owner = yield* creation.create(input).pipe(Effect.forkChild)

      yield* Deferred.await(placing)

      const competing = yield* creation
        .create({ ...input, background: true, text: 'Competing prompt' })
        .pipe(Effect.result)

      yield* Deferred.succeed(proceed, undefined)

      expect(competing).toMatchObject({ _tag: 'Failure', failure: { reason: 'InvalidInput' } })
      expect(yield* threads.starts.unfinished).toEqual([])

      const id = yield* Fiber.join(owner)

      yield* Stream.runDrain(execution.follow({ id, after: 0, resume: false }))

      expect(provider.requests.map(({ threadId }) => threadId)).toEqual([id])
    }),
  )
})

test('recovers a saved creation on a retired model but refuses that model for a new one', async () => {
  await run(
    Effect.gen(function* () {
      const provider = scriptedProvider(
        [() => Stream.make(assistantText('Recovered.'), responseEnded())],
        [retiredModel(stubModel)],
      )

      const scenario = yield* placement({ provider })
      const { database, authority, request, creation, threads, execution } = scenario

      const reader = yield* WorkspaceReader.pipe(
        Effect.provide(localWorkspace(database, authority)),
      )

      const input = { ...request, checkout: { _tag: 'Current' } as const }

      expect((yield* creation.create(input).pipe(Effect.flip)).reason).toBe('InvalidSettings')

      const reserved = yield* threads.starts.reserve({ ...input, background: true })

      if (reserved._tag !== 'Start') {
        return yield* Effect.die('Expected a new thread')
      }

      const { id } = reserved

      yield* restart(scenario)

      const settled = yield* watchThread(reader, execution, id).pipe(
        Stream.filter((frame) => frame._tag === 'Detail' && frame.thread.starting !== true),
        Stream.runHead,
      )

      expect(Option.getOrThrow(settled)).not.toMatchObject({ thread: { status: 'Failed' } })

      yield* Stream.runDrain(execution.follow({ id, after: 0, resume: false }))

      expect(provider.requests.map(({ model }) => model)).toEqual(['stub'])
    }),
  )
})
