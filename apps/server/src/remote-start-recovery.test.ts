import { expect, test } from 'bun:test'

import { readInputReceiptEvents, ThreadStore } from '@harness/agent-loop/thread-store'
import { Effect, Layer, Option } from 'effect'

import { access, workspaceClient } from './attachments.fixture.ts'
import { git, localBranches, provisionalBranch } from './git-checkout.ts'
import { previewProjectFolders } from './preview-project-folders.ts'
import { remote } from './remote-project.fixture.ts'
import { renameAutomaticBranch } from './rename-branch.ts'
import { pollUntil, run } from './scenario.test-utils.ts'
import { serveWorkspace } from './server.ts'
import { ThreadCreation } from './thread-creation.ts'
import { ThreadExecution } from './thread-execution.ts'
import { localWorkspace } from './workspace.ts'
import { allocateWorktree } from './worktree-allocation.ts'
import { commit, restart } from './worktree-placement.fixture.ts'

const placed = Effect.gen(function* () {
  const scenario = yield* remote()
  const { threads, database, first, project, reclaim, input, reader, root } = scenario
  const { inputId, model, speed, thinking } = input

  const { id } = yield* threads.starts
    .reserve(input)
    .pipe(Effect.filterOrFail((result) => result._tag === 'Start'))

  const { allocation } = Option.getOrThrow(yield* threads.starts.remote(id))

  yield* threads.starts.pinHead(id, inputId, first)

  const { path: cwd, automaticBranch } = yield* allocateWorktree({
    project,
    allocation,
    root,
    reserved: reclaim.reserved,
    start: Effect.succeed(first),
    branches: yield* localBranches(project),
    automaticName: provisionalBranch(inputId),
  })

  yield* threads.create({
    startId: id,
    cwd,
    project,
    automaticBranch,
    origin: inputId,
    model,
    speed,
    thinking,
    systemPrompt: 'Saved instructions',
  })

  const queued = ThreadStore.pipe(
    Effect.flatMap((store) =>
      store.append(id, {
        _tag: 'InputQueued',
        inputId,
        text: input.text,
        delivery: 'Interrupt',
        attachments: [],
        mentions: [],
      }),
    ),
    Effect.provide(ThreadStore.sqlite(database)),
  )

  return {
    ...scenario,
    id,
    cwd,
    queued,
    read: reader.GetThread({ id }),
    events: readInputReceiptEvents(database, id, inputId),
  }
})

test('restart never submits a placed start after its branch advanced past the pinned commit', () =>
  run(
    Effect.gen(function* () {
      const scenario = yield* placed
      const { id, cwd, read, events, provider } = scenario

      yield* git(cwd, [...commit, '--allow-empty', '-m', 'Changed after placement'])

      const changed = yield* git(cwd, ['rev-parse', 'HEAD'])

      yield* restart(scenario)

      const failed = yield* pollUntil(
        read,
        (thread) => thread.startup?.failure !== undefined || !thread.starting,
      )

      expect(failed.id).toBe(id)
      expect(failed.startup?.failure).toBe('WorktreeConflict')
      expect(yield* git(cwd, ['rev-parse', 'HEAD'])).toBe(changed)
      expect(yield* events).toEqual([])
      expect(provider.requests).toEqual([])
    }),
  ))

test('an exact replay resumes a settled queue once and does not recreate missing input', () =>
  run(
    Effect.gen(function* () {
      const scenario = yield* placed
      const { id, threads, read, events, provider, input, queued } = scenario

      yield* threads.starts.settle(id, null)

      const creation = yield* restart(scenario)

      expect((yield* Effect.flip(creation.create(input))).reason).toBe('InvalidInput')

      yield* queued

      expect((yield* Effect.flip(creation.create({ ...input, speed: 'fast' }))).reason).toBe(
        'InvalidInput',
      )

      expect(yield* creation.create(input)).toBe(id)

      yield* pollUntil(read, (thread) => thread.status === 'Done')

      expect(yield* creation.create(input)).toBe(id)
      expect((yield* events).map((event) => event._tag)).toEqual(['InputQueued', 'InputAccepted'])
      expect(provider.requests.map((call) => call.threadId)).toEqual([id])
    }),
  ))

test('restart accepts a recorded automatic rename but not a later unrecorded rename', () =>
  run(
    Effect.gen(function* () {
      const scenario = yield* placed
      const { id, cwd, threads, reclaim, input, read, provider, queued } = scenario

      yield* queued

      yield* renameAutomaticBranch(
        threads,
        reclaim,
        { _tag: 'Coordinator', owner: id, path: cwd },
        'fix/login',
      )

      yield* git(cwd, ['branch', '-m', 'unexpected'])

      const creation = yield* restart(scenario)

      expect(
        (yield* pollUntil(read, (thread) => !!thread.startup?.failure || !thread.starting)).startup
          ?.failure,
      ).toBe('WorktreeConflict')

      expect(provider.requests).toEqual([])

      yield* git(cwd, ['branch', '-m', 'fix/login'])

      expect(yield* creation.create(input)).toBe(id)

      const completed = yield* pollUntil(
        read,
        (thread) => !!thread.startup?.failure || thread.status === 'Done',
      )

      expect(completed.status).toBe('Done')
      expect(completed.branch).toBe('fix/login')
      expect(provider.requests.map((call) => call.threadId)).toEqual([id])
    }),
  ))

test('a browser can retry only the exact failed remote startup, never initiate one', () =>
  run(
    Effect.gen(function* () {
      const { input, threads, database, authority, execution, creation, reader, provider } =
        yield* remote()

      const { url } = yield* serveWorkspace({
        port: 0,
        token: access,
        workspace: localWorkspace(database, authority),
        folders: previewProjectFolders,
        execution: Layer.succeed(ThreadExecution, execution),
        creation: Layer.succeed(ThreadCreation, creation),
      })

      const rpc = yield* workspaceClient(url)
      const retry = rpc.CreateThread(input)

      expect((yield* Effect.flip(retry)).reason).toBe('Unauthorized')

      const { id } = yield* threads.starts
        .reserve(input)
        .pipe(Effect.filterOrFail((result) => result._tag === 'Start'))

      expect((yield* Effect.flip(retry)).reason).toBe('Unauthorized')

      yield* threads.starts.settle(id, 'RemoteUnavailable')

      expect((yield* Effect.flip(rpc.CreateThread({ ...input, text: 'Different' }))).reason).toBe(
        'Unauthorized',
      )

      expect(yield* retry).toBe(id)

      yield* pollUntil(reader.GetThread({ id }), (thread) => thread.status === 'Done')

      expect((yield* Effect.flip(retry)).reason).toBe('Unauthorized')
      expect(provider.requests.map((call) => call.threadId)).toEqual([id])
    }),
  ))
