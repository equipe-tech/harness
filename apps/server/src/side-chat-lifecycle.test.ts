import { expect, setDefaultTimeout, test } from 'bun:test'

import { ProviderError } from '@harness/agent-loop/model-provider'
import { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Option, Stream } from 'effect'

import { pollUntil, reply, run, tagged } from './scenario.test-utils.ts'
import { ask, reasonOf, sideProject, sideServer, working } from './side-chats.fixture.ts'

setDefaultTimeout(30_000)

const side = ThreadId.make('side')

test('an archive stops a side chat that starts after the archive read its members', () =>
  run(
    Effect.gen(function* () {
      const project = yield* sideProject
      const { archives } = project.threads
      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const { rpc, authority, create, settled } = yield* sideServer(
        project,
        { Plan: reply('Planned.'), Wait: working },
        (id) =>
          id === side
            ? Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(release))
            : Effect.void,
      )

      const parent = yield* create('Plan')

      yield* settled(parent)

      const { withWorkers, archive } = archives
      let started: Fiber.Fiber<unknown, unknown> | undefined

      Object.assign(archives, {
        withWorkers: (id: ThreadId) =>
          Effect.tap(withWorkers(id), () =>
            Effect.gen(function* () {
              if (started === undefined) {
                started = yield* Effect.forkDetach(rpc.StartSideChat(ask(parent, 'side', 'Wait')))

                yield* Deferred.await(reached)
              }
            }),
          ),
        archive: (...request: Parameters<typeof archive>) =>
          Effect.ensuring(archive(...request), Deferred.succeed(release, undefined)),
      })

      yield* rpc.ArchiveThread({ id: parent })

      if (started) {
        yield* Fiber.await(started)
      }

      const events = yield* project.store.read(side)

      expect(tagged(events, 'InputAccepted')).toHaveLength(1)
      expect(events.at(-1)?._tag).toBe('RunCancelled')
      expect(authority.running.has(side)).toBe(false)

      for (const id of [parent, side]) {
        expect(Option.getOrThrow(yield* project.threads.find(id)).archivedAt).toBeNumber()
      }
    }),
  ))

test('a finish that meets a message in delivery stops its run instead of hiding it', () =>
  run(
    Effect.gen(function* () {
      const project = yield* sideProject
      const { sideChats } = project.threads

      const { rpc, authority, create, settled, send, change } = yield* sideServer(project, {
        Plan: reply('Planned.'),
        Wait: working,
      })

      const parent = yield* create('Plan')

      yield* settled(parent)

      yield* rpc.StartSideChat(ask(parent, 'side', 'Plan'))

      yield* settled(side)

      const finish = change(side, { _tag: 'Finish' })

      yield* finish

      const reopened = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const { reopen } = sideChats

      Object.assign(sideChats, {
        reopen: (id: ThreadId) =>
          Effect.tap(reopen(id), () =>
            Effect.andThen(Deferred.succeed(reopened, undefined), Deferred.await(release)),
          ),
      })

      const sending = yield* Effect.forkChild(send(side, 'Wait'))

      yield* Deferred.await(reopened)

      const finishing = yield* Effect.forkChild(finish)

      yield* Effect.timeoutOption(Fiber.await(finishing), '250 millis')

      yield* Deferred.succeed(release, undefined)

      yield* Fiber.join(sending)

      yield* Fiber.join(finishing)

      const { status, sideChat } = yield* rpc.GetThread({ id: side })

      expect(sideChat?.finishedAt).toBeNumber()
      expect(status).toBe('Idle')
      expect(authority.running.has(side)).toBe(false)
      expect((yield* project.store.read(side)).at(-1)?._tag).toBe('RunCancelled')
    }),
  ))

test('archiving and deleting a parent stop its side chats and keep what an opened thread reads', () =>
  run(
    Effect.gen(function* () {
      const project = yield* sideProject
      const { fs, threads, store } = project
      let broken = true

      const server = yield* sideServer(project, {
        'Plan the parser': reply('Planned.'),
        'Why?': reply('Because.'),
        'Wait for me': working,
        Break: () =>
          broken
            ? Stream.fail(new ProviderError({ reason: 'InvalidRequest', message: 'Fixture.' }))
            : reply('Still here.')(),
      })

      const { rpc, settled, held, send, change, authority } = server
      const parent = yield* server.create('Plan the parser', true)
      const opened = ThreadId.make('opened')
      const removed = ThreadId.make('removed')
      const busy = ThreadId.make('busy')
      const summarized = ThreadId.make('summarized')

      yield* settled(parent)

      const { cwd } = Option.getOrThrow(yield* threads.find(parent))

      yield* rpc.StartSideChat(ask(parent, 'opened', 'Why?'))

      yield* rpc.StartSideChat(ask(parent, 'removed', 'Wait for me'))

      yield* rpc.StartSideChat(ask(parent, 'busy', 'Wait for me'))

      yield* rpc.StartSideChat(ask(parent, 'summarized', 'Why?'))

      yield* settled(opened)

      yield* settled(summarized)

      yield* rpc.DeleteSideChat({ id: removed })

      yield* rpc.DeleteSideChat({ id: removed })

      expect(yield* store.read(removed)).toEqual([])
      expect(Option.isNone(yield* threads.find(removed))).toBe(true)
      expect(server.forgotten).toEqual([[removed]])
      expect(yield* fs.exists(cwd)).toBe(true)
      expect(yield* reasonOf(rpc.DeleteSideChat({ id: parent }))).toBe('InvalidInput')

      yield* change(summarized, { _tag: 'OpenAsThread' })

      expect(yield* reasonOf(change(busy, { _tag: 'OpenAsThread' }))).toBe('OpenRun')

      expect(
        yield* reasonOf(rpc.ArchiveCompletedThread({ id: parent, completedRevision: 'stale' })),
      ).toBe('DeletionChanged')

      expect(authority.running.has(busy)).toBe(true)

      const { worktree } = yield* rpc.ArchiveThread({ id: parent })

      expect(worktree).toMatchObject({ _tag: 'Kept', path: cwd })
      expect((yield* store.read(busy)).at(-1)?._tag).toBe('RunCancelled')
      expect(Option.getOrThrow(yield* threads.find(busy)).archivedAt).toBeNumber()
      expect(yield* reasonOf(send(busy, 'Late'))).toBe('Archived')

      yield* rpc.UnarchiveThread({ id: parent })

      yield* send(busy, 'Wait for me')

      const summary = yield* server.execution.summarizeInheritance(
        summarized,
        Option.getOrThrow(yield* threads.find(summarized)),
      )

      yield* store.appendBatch(summarized, summary ? [summary.event] : [])

      yield* send(summarized, 'Wait for me')

      yield* pollUntil(store.read(busy), (events) => tagged(events, 'InputAccepted').length === 2)

      const impact = yield* rpc.GetThreadDeletion({ id: parent })

      expect(impact).toMatchObject({ workers: 0, worktree: { path: cwd, state: 'Shared' } })

      const before = server.rows(parent)

      const remove = Effect.flatMap(rpc.GetThreadDeletion({ id: parent }), (confirmed) =>
        rpc.DeleteThread({ id: parent, confirmed }),
      )

      expect(yield* reasonOf(remove)).toBe('InheritorOpenRun')
      expect(authority.running.has(busy)).toBe(true)

      yield* server.execution.stop(summarized)

      yield* change(opened, { _tag: 'OpenAsThread' })

      yield* send(opened, 'Wait for me')

      expect(yield* reasonOf(remove)).toBe('InheritorOpenRun')
      expect(server.rows(parent)).toEqual(before)
      expect(authority.running.has(busy)).toBe(true)
      expect(tagged(yield* store.read(opened), 'InheritedHistoryCompacted')).toEqual([])

      yield* server.execution.stop(opened)

      yield* send(opened, 'Break')

      const paused = yield* held(opened)

      expect(yield* remove).toEqual({ _tag: 'Kept', path: cwd, reason: 'Shared' })
      expect(Option.isNone(yield* threads.find(busy))).toBe(true)
      expect(server.rows(parent)).toEqual([])

      broken = false

      yield* server.execution
        .follow({ id: opened, after: paused.length, resume: true })
        .pipe(Stream.runDrain)

      const events = yield* settled(opened)

      expect(tagged(events, 'InheritedHistoryCompacted')).toHaveLength(1)
      expect(tagged(events, 'RunEnded').at(-1)?.runId).toBe(tagged(paused, 'RunPaused')[0]?.runId)
      expect(JSON.stringify(server.requests.at(-1)?.messages)).toContain('Plan the parser')

      const { timeline } = yield* rpc.GetThread({ id: opened })

      expect(timeline.at(-1)).toMatchObject({ _tag: 'Message', text: 'Still here.' })
      expect(yield* fs.exists(cwd)).toBe(true)
    }),
  ))
