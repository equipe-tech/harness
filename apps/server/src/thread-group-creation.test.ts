import { expect, test } from 'bun:test'

import { threadDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { InputId, ThreadId } from '@harness/contracts/ids'
import type { Checkout } from '@harness/contracts/workspace-rpc'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import { Context, Deferred, Effect, Fiber, Layer, Option, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { git, localBranches } from './git-checkout.ts'
import { archivedAndCleaned, run } from './scenario.test-utils.ts'
import { watchThread } from './thread-watch.ts'
import { makeTimelineBases } from './timeline-bases.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'
import { placement } from './worktree-placement.fixture.ts'

const groupedProject = Effect.fnUntraced(function* (options?: Parameters<typeof placement>[0]) {
  const scenario = yield* placement(options)
  const { database, execution, source, project, request } = scenario

  const reader = yield* WorkspaceReader.pipe(
    Effect.provide(localWorkspace(database, scenario.authority)),
  )

  const coordination = makeCoordination(database)
  const selection = { project, threads: [source], name: 'API' }
  const created = yield* coordination.group({ ...selection, action: 'create' })
  const group = created.groups[0]?.id ?? 'missing'
  const input = { ...request, group, checkout: { _tag: 'Current' } as const }

  const settled = (id: ThreadId) =>
    watchThread(reader, execution, id).pipe(
      Stream.filter(
        (frame) =>
          frame._tag === 'Detail' && (!frame.thread.starting || frame.thread.status === 'Failed'),
      ),
      Stream.runHead,
      Effect.andThen(reader.GetThread({ id })),
    )

  return { ...scenario, coordination, group, input, selection, reader, settled }
})

const pendingGroupStart = Effect.fnUntraced(function* (checkout: Checkout) {
  const placing = yield* Deferred.make<void>()
  const proceed = yield* Deferred.make<void>()

  const scenario = yield* groupedProject({
    beforeCheckout: () =>
      Deferred.succeed(placing, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
  })

  const { creation, reader, group, request } = scenario
  const start = { ...request, background: true as const, checkout }
  const create = creation.create({ ...start, group })
  const id = yield* create

  yield* Deferred.await(placing)

  return {
    ...scenario,
    id,
    create,
    conflict: Effect.flip(creation.create(start)),
    detail: reader.GetThread({ id }),
    finish: Deferred.succeed(proceed, undefined).pipe(Effect.andThen(scenario.settled(id))),
  }
})

test('places a reserved chat in the renamed group and never undoes a later ungroup on replay', () =>
  run(
    Effect.gen(function* () {
      const pending = yield* pendingGroupStart({ _tag: 'NewWorktree', base: 'main' })
      const { coordination, project, group, source, id, create, conflict } = pending

      const workers = yield* Layer.build(
        localWorkspace(pending.database, pending.authority).pipe(
          Layer.provide(threadDatabaseWorkers(pending.database)),
        ),
      )

      const readers = [pending.reader, Context.get(workers, WorkspaceReader)]

      const listed = Effect.forEach(readers, (reader) =>
        Effect.map(
          reader.readWorkspace(),
          ({ threads }) => threads.find((thread) => thread.id === id)?.group,
        ),
      )

      const original = { id: group, name: 'API' }

      expect(yield* pending.detail).toMatchObject({
        starting: true,
        group: original,
        startup: { request: { group } },
      })

      expect(yield* listed).toEqual([original, original])
      expect(yield* create).toBe(id)
      expect((yield* conflict).reason).toBe('InvalidInput')

      yield* coordination.group({ action: 'rename', project, group, name: 'Server', icon: 'bolt' })

      const renamed = { id: group, name: 'Server', icon: 'bolt' } as const

      expect(yield* listed).toEqual([renamed, renamed])
      expect((yield* pending.finish).group).toEqual(renamed)

      yield* Stream.runDrain(pending.execution.follow({ id, after: 0, resume: false }))

      yield* coordination.group({
        action: 'ungroup',
        project,
        group,
        name: 'Server',
        threads: [source, id],
      })

      expect(yield* create).toBe(id)
      expect((yield* conflict).reason).toBe('InvalidInput')
      expect((yield* coordination.get(project)).groups).toEqual([])

      yield* archivedAndCleaned(pending.archive, id)

      expect(yield* create).toBe(id)
      expect((yield* pending.detail).archivedAt).toBeNumber()
      expect(pending.provider.requests.map(({ threadId }) => threadId)).toEqual([id])
    }),
  ))

test('an open reserved chat shows a group rename without waiting for the database check', () =>
  run(
    Effect.gen(function* () {
      const pending = yield* pendingGroupStart({ _tag: 'NewWorktree', base: 'main' })
      const { coordination, execution, project, group, id, reader } = pending

      yield* Effect.gen(function* () {
        const pull = yield* Stream.toPull(
          watchThread(reader, execution, id, { metadata: true, patches: makeTimelineBases() }),
        )

        expect(yield* pull).toMatchObject([
          {
            _tag: 'Detail',
            thread: { id, starting: true, sequence: 0, group: { id: group, name: 'API' } },
          },
        ])

        yield* coordination.group({
          action: 'rename',
          project,
          group,
          name: 'Server',
          icon: 'bolt',
        })

        execution.changes.publishGroups()

        expect(yield* pull).toMatchObject([
          {
            _tag: 'Patch',
            from: 0,
            thread: {
              id,
              starting: true,
              sequence: 0,
              group: { id: group, name: 'Server', icon: 'bolt' },
            },
            timeline: [],
          },
        ])
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer()))

      yield* pending.finish
    }),
  ))

test('ungroup accepts a confirmed reservation but not a thread the group never had', () =>
  run(
    Effect.gen(function* () {
      const pending = yield* pendingGroupStart({ _tag: 'NewWorktree', base: 'main' })
      const { coordination, project, group, source, id, selection } = pending
      const ungroup = { ...selection, action: 'ungroup', group } as const
      const stranger = ThreadId.make('stranger')

      const refused = yield* Effect.flip(
        coordination.group({ ...ungroup, threads: [source, id, stranger] }),
      )

      expect(refused.reason).toBe('InvalidSettings')

      expect((yield* coordination.group({ ...ungroup, threads: [source, id] })).groups).toEqual([])

      expect((yield* pending.finish).startup?.failure).toBe('InvalidSettings')
      expect((yield* coordination.get(project)).groups).toEqual([])
    }),
  ))

test('refuses a group removed during preparation before switching branches and on retry', () =>
  run(
    Effect.gen(function* () {
      const pending = yield* pendingGroupStart({ _tag: 'Branch', branch: 'other' })
      const { coordination, group, selection, input, threads, provider, project } = pending

      yield* git(project, ['branch', 'other'])

      yield* coordination.group({ ...selection, action: 'ungroup', group })

      expect((yield* pending.finish).startup).toMatchObject({
        failure: 'InvalidSettings',
        request: { group },
      })

      expect(yield* git(project, ['branch', '--show-current'])).toBe('main')
      expect((yield* Effect.flip(pending.create)).reason).toBe('InvalidSettings')
      expect((yield* pending.detail).startup?.revision).toBe(0)
      expect(yield* threads.createdBy(input.inputId)).toEqual(Option.none())
      expect(provider.requests).toEqual([])
    }),
  ))

test('removes the new worktree when its group disappears between checkout and placement', () =>
  run(
    Effect.gen(function* () {
      const allocated = yield* Deferred.make<string>()
      const proceed = yield* Deferred.make<void>()

      const { creation, coordination, group, selection, input, threads, provider, project, fs } =
        yield* groupedProject({
          beforeInstructions: (cwd) =>
            Deferred.succeed(allocated, cwd).pipe(Effect.andThen(Deferred.await(proceed))),
        })

      const creating = yield* creation
        .create({
          ...input,
          checkout: { _tag: 'NewWorktree', base: 'main', name: 'fix/login' },
        })
        .pipe(Effect.flip, Effect.forkChild)

      const path = yield* Deferred.await(allocated)

      expect(yield* fs.exists(path)).toBe(true)
      expect((yield* localBranches(project)).toSorted()).toEqual(['fix/login', 'main'])

      yield* coordination.group({ ...selection, action: 'ungroup', group })

      yield* Deferred.succeed(proceed, undefined)

      expect((yield* Fiber.join(creating)).reason).toBe('InvalidSettings')
      expect(yield* threads.createdBy(input.inputId)).toEqual(Option.none())
      expect(yield* fs.exists(path)).toBe(false)
      expect(yield* localBranches(project)).toEqual(['main'])
      expect(provider.requests).toEqual([])
    }),
  ))

test('rejects an archived-only group before reservation or synchronous checkout', () =>
  run(
    Effect.gen(function* () {
      const { archive, source, project, creation, input, threads, provider } =
        yield* groupedProject()

      const start = { ...input, checkout: { _tag: 'Branch', branch: 'other' } as const }

      yield* git(project, ['branch', 'other'])

      yield* archivedAndCleaned(archive, source)

      const reserved = yield* Effect.flip(creation.create({ ...start, background: true }))

      expect(reserved.reason).toBe('InvalidSettings')
      expect((yield* Effect.flip(creation.create(start))).reason).toBe('InvalidSettings')
      expect(yield* git(project, ['branch', '--show-current'])).toBe('main')
      expect(yield* threads.starts.unfinished).toEqual([])
      expect(yield* threads.createdBy(input.inputId)).toEqual(Option.none())
      expect(provider.requests).toEqual([])
    }),
  ))

test('a queued start cannot switch branches after its last selectable member is archived', () =>
  run(
    Effect.gen(function* () {
      const scenario = yield* groupedProject()
      const { project, creation, input, threads, provider, reclaim, source } = scenario

      yield* git(project, ['branch', 'other'])

      const start = creation.create({
        ...input,
        background: true,
        checkout: { _tag: 'Branch', branch: 'other' },
      })

      const id = yield* reclaim.exclusive(
        start.pipe(Effect.tap(() => threads.archives.archive(source, 1234))),
      )

      expect((yield* scenario.settled(id)).startup?.failure).toBe('InvalidSettings')
      expect(yield* git(project, ['branch', '--show-current'])).toBe('main')
      expect(yield* threads.createdBy(input.inputId)).toEqual(Option.none())
      expect(provider.requests).toEqual([])
    }),
  ))

test('a failed placement cannot qualify a group but can resume when a member returns', () =>
  run(
    Effect.gen(function* () {
      const scenario = yield* groupedProject()
      const { archive, source, input, creation, threads, provider, execution } = scenario
      const request = { ...input, background: true as const }

      const { id } = yield* threads.starts
        .reserve(request)
        .pipe(Effect.filterOrFail((result) => result._tag === 'Start'))

      const { model, speed, thinking, inputId, group, project } = input

      yield* threads.create({
        startId: id,
        origin: inputId,
        group,
        cwd: project,
        model,
        speed,
        thinking,
        systemPrompt: '',
      })

      yield* threads.starts.settle(id, 'Unavailable')

      yield* archivedAndCleaned(archive, source)

      expect(yield* scenario.reader.GetThread({ id })).toMatchObject({
        id,
        starting: true,
        status: 'Failed',
        group: { id: group, name: 'API' },
      })

      const other = creation.create({ ...request, inputId: InputId.make('other') })

      expect((yield* Effect.flip(other)).reason).toBe('InvalidSettings')
      expect((yield* Effect.flip(creation.create(request))).reason).toBe('InvalidSettings')
      expect(provider.requests).toEqual([])

      yield* archive.unarchive(source)

      expect(yield* creation.create(request)).toBe(id)
      expect((yield* scenario.settled(id)).group?.id).toBe(group)

      yield* Stream.runDrain(execution.follow({ id, after: 0, resume: false }))

      expect(provider.requests.map(({ threadId }) => threadId)).toEqual([id])
    }),
  ))

test('rejects a foreign group before reserving a chat or switching branches', () =>
  run(
    Effect.gen(function* () {
      const { project, creation, coordination, threads, input, provider } = yield* groupedProject()

      const other = yield* threads.create({
        cwd: '/other',
        model: 'stub',
        speed: 'standard',
        thinking: 'low',
        systemPrompt: '',
      })

      const foreign = yield* coordination.group({
        project: '/other',
        action: 'create',
        threads: [other],
      })

      const group = foreign.groups[0]?.id ?? 'missing'
      const start = { ...input, group, checkout: { _tag: 'Branch', branch: 'other' } as const }

      yield* git(project, ['branch', 'other'])

      expect((yield* Effect.flip(creation.create({ ...start, background: true }))).reason).toBe(
        'InvalidSettings',
      )

      expect((yield* Effect.flip(creation.create(start))).reason).toBe('InvalidSettings')
      expect(yield* git(project, ['branch', '--show-current'])).toBe('main')
      expect(yield* threads.starts.unfinished).toEqual([])
      expect(yield* threads.createdBy(input.inputId)).toEqual(Option.none())
      expect(provider.requests).toEqual([])
    }),
  ))

test('refuses to submit an unaccepted placement moved out of its requested group', () =>
  run(
    Effect.gen(function* () {
      const { project, creation, coordination, threads, input, group, provider } =
        yield* groupedProject()

      const { model, speed, thinking, inputId } = input

      const id = yield* threads.create({
        model,
        speed,
        thinking,
        origin: inputId,
        group,
        cwd: project,
        systemPrompt: '',
      })

      yield* coordination.group({ action: 'remove', project, group, threads: [id] })

      expect((yield* Effect.flip(creation.create(input))).reason).toBe('InvalidSettings')
      expect(yield* threads.createdBy(inputId)).toEqual(Option.some(id))
      expect(provider.requests).toEqual([])
    }),
  ))
