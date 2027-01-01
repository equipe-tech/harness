import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Layer, Option } from 'effect'

import { git } from './git-checkout.ts'
import { planRequest } from './request-intent.ts'
import { appendEvents, archivedAndCleaned, run, startedInput } from './scenario.test-utils.ts'
import { goal } from './team-board.fixture.ts'
import { makeTeamBoard } from './team-board.ts'
import { ThreadDeletion, threadDeletionLayer } from './thread-deletion.ts'
import { ThreadExecution } from './thread-execution.ts'
import { residentThread } from './thread-lookup.ts'
import { ended } from './thread-requests.events.fixture.ts'
import { placement } from './worktree-placement.fixture.ts'
import { WorktreeReclaim } from './worktree-reclaim.ts'

const settings = { model: 'stub', thinking: 'low', speed: 'standard' }

const protect = Effect.fnUntraced(function* (
  { database, authority }: Effect.Success<ReturnType<typeof placement>>,
  threadId: ThreadId,
) {
  const board = yield* makeTeamBoard(database, authority)
  const inputId = InputId.make('plan')
  const runId = RunId.make('plan')
  const call = { threadId, runId, toolCallId: ToolCallId.make('open') }

  yield* appendEvents(database, threadId, startedInput(inputId, runId))

  yield* authority.withOwnership(threadId, (owner) =>
    owner.trackRun(board.open(call, goal, { threadId, inputId, audience: null })),
  )

  yield* appendEvents(database, threadId, [ended(runId)])
})

test('refuses a protected group before switching the project branch or reserving a start', () =>
  run(
    Effect.gen(function* () {
      const scenario = yield* placement()
      const { database, source, project, request, creation, threads } = scenario

      yield* protect(scenario, source)

      const { groups } = yield* makeCoordination(database).get(project)
      const group = yield* Effect.fromNullishOr(groups[0]?.id)
      const input = { ...request, group, checkout: { _tag: 'Branch', branch: 'other' } as const }

      yield* git(project, ['branch', 'other'])

      const refusal = yield* Effect.flip(creation.create(input))

      expect(yield* git(project, ['branch', '--show-current'])).toBe('main')
      expect(refusal.reason).toBe('InvalidSettings')

      expect((yield* Effect.flip(creation.create({ ...input, background: true }))).reason).toBe(
        'InvalidSettings',
      )

      expect(yield* threads.starts.unfinished).toEqual([])
    }),
  ))

test('rejects implicit Board membership before queuing a start for remote preparation', () =>
  run(
    Effect.gen(function* () {
      const scenario = yield* placement()
      const { database, source, threads, creation, project } = scenario

      yield* git(project, ['remote', 'add', 'origin', project])

      yield* git(project, ['update-ref', 'refs/remotes/origin/main', 'main'])

      const start = planRequest(
        residentThread(threads),
        makeCoordination(database),
        { threadId: source, runId: RunId.make('next'), toolCallId: ToolCallId.make('start') },
        'start_thread',
        { task: 'Review', checkout: 'new', base: 'origin/main' },
        creation.checkAgent,
      )

      expect(yield* start).toMatchObject({ event: { create: { checkout: { fromRemote: true } } } })

      yield* protect(scenario, source)

      expect(yield* Effect.result(start)).toMatchObject({
        _tag: 'Failure',
        failure: { _tag: 'ToolFailure' },
      })
    }),
  ))

test('checks the group inherited by an agent before allocating a checkout', () =>
  run(
    Effect.gen(function* () {
      const allocated: Array<string> = []

      const scenario = yield* placement({
        beforeInstructions: (path) =>
          Effect.sync(() => {
            allocated.push(path)
          }),
      })

      const { source, creation, request, threads } = scenario

      yield* protect(scenario, source)

      const input = { ...request, checkout: { ...request.checkout, base: 'main' } }
      const peer = ThreadId.make('peer')
      const start = creation.placeAgent(peer, input, undefined, source)
      const refusal = yield* Effect.flip(start)

      expect(allocated).toEqual([])
      expect(refusal.reason).toBe('InvalidSettings')
      expect(yield* threads.starts.openAllocation(peer, input.inputId)).toEqual(Option.none())
    }),
  ))

test('leaves a reclaimed worktree absent when restoring the thread would readmit a member', () =>
  run(
    Effect.gen(function* () {
      const scenario = yield* placement()
      const { project, root, fs, threads, reclaim, archive } = scenario
      const cwd = join(root, 'feature')

      yield* git(project, ['worktree', 'add', '-q', '-b', 'feature', cwd])

      const id = yield* threads.create({ project, cwd, ...settings, systemPrompt: '' })

      yield* protect(scenario, id)

      yield* reclaim.configure({ hours: 0, snapshotChanges: true })

      expect((yield* archivedAndCleaned(archive, id))._tag).toBe('Removed')

      const refusal = yield* Effect.flip(archive.unarchive(id))

      expect(yield* fs.exists(cwd)).toBe(false)
      expect(refusal.reason).toBe('InvalidSettings')
      expect(Option.getOrThrow(yield* threads.find(id)).archivedAt).toBeNumber()
    }),
  ))

test('keeps a side chat running when deleting the last group member is forbidden', () =>
  run(
    Effect.gen(function* () {
      const scenario = yield* placement()
      const { database, source, authority, threads, reclaim, execution } = scenario

      const services = Layer.mergeAll(
        Layer.succeed(ThreadCatalog, threads),
        Layer.succeed(WorktreeReclaim, reclaim),
        Layer.succeed(ThreadExecution, execution),
      )

      const deletion = yield* ThreadDeletion.pipe(
        Effect.provide(threadDeletionLayer(authority).pipe(Layer.provide(services))),
      )

      yield* protect(scenario, source)

      const id = ThreadId.make('side')

      yield* threads.sideChats.create({
        id,
        parent: source,
        through: 3,
        access: 'ReadOnly',
        settings,
        account: null,
      })

      yield* appendEvents(database, id, startedInput(InputId.make('ask'), RunId.make('answer')))

      const confirmed = yield* deletion.impact(source)
      const refusal = yield* Effect.flip(deletion.remove(source, confirmed))

      expect(yield* threads.openRun(id)).toBe(RunId.make('answer'))
      expect(refusal.reason).toBe('InvalidSettings')
    }),
  ))
