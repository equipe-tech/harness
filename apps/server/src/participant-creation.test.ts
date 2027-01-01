import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadId } from '@harness/contracts/ids'
import { makeCoordination } from '@harness/thread-runtime/coordination'
import { Context, Deferred, Effect, Fiber, FileSystem, Layer, Option, Stream } from 'effect'

import { git, readCheckout } from './git-checkout.ts'
import { createThread, reply, run } from './scenario.test-utils.ts'
import { sideProject, sideServer } from './side-chats.fixture.ts'
import { ThreadCreation } from './thread-creation.ts'
import { setCollaboration } from './thread-requests.fixture.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'
import { commit, placement, restart } from './worktree-placement.fixture.ts'

const key = ThreadId.make('0282768a-00d7-4394-a2b1-e946ab29dcaa')

const threadIds = (database: string) => {
  using db = new Database(database, { readonly: true })

  return db.query('SELECT id FROM threads').all()
}

const reviewer = (conversation: ThreadId) => ({
  conversation,
  id: key,
  title: 'API reviewer',
  model: 'stub',
  thinking: 'low',
  speed: 'fast',
})

const replaceProject = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, project: string) {
  yield* fs.rename(project, project + '-original')

  yield* fs.makeDirectory(project)

  yield* fs.writeFileString(join(project, 'AGENTS.md'), 'Replacement instructions.')
})

test('refuses a replacement project and uses only the restored instructions on retry', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* sideProject
      const { project, fs, database } = fixture
      const server = yield* sideServer(fixture, { Start: reply('Ready'), Review: reply('Done') })
      const conversation = yield* server.create('Start')

      yield* server.settled(conversation)

      yield* fs.writeFileString(join(project, 'AGENTS.md'), 'Original instructions.')

      yield* replaceProject(fs, project)

      const add = server.rpc.AddParticipant(reviewer(conversation))
      const attempted = yield* add.pipe(Effect.result)
      const beforeRetry = threadIds(database)

      yield* fs.rename(project, project + '-replacement')

      yield* fs.rename(project + '-original', project)

      const id = yield* add

      expect(id).not.toBe(key)

      yield* server.send(id, 'Review')

      yield* server.settled(id)

      const prompt = server.requests.at(-1)?.systemPrompt

      expect(prompt).not.toContain('Replacement instructions.')
      expect(prompt).toContain('Original instructions.')
      expect(attempted).toMatchObject({ _tag: 'Failure', failure: { reason: 'WorktreeConflict' } })
      expect(beforeRetry).toEqual([{ id: conversation }])
    }),
  ))

test('discards the prompt if the project is replaced during preparation', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const { source, threads, reclaim, creation, database } = yield* placement({
        beforeCheckout: (project) => replaceProject(fs, project).pipe(Effect.orDie),
      })

      yield* reclaim.recovery.ensure({
        ...Option.getOrThrow(yield* threads.find(source)),
        id: source,
      })

      const attempt = yield* creation.addParticipant(reviewer(source)).pipe(Effect.result)

      expect(attempt).toMatchObject({ _tag: 'Failure', failure: { reason: 'WorktreeConflict' } })
      expect(threadIds(database)).toEqual([{ id: source }])
    }),
  ))

const managed = { _tag: 'NewWorktree', base: 'main' } as const
const named = { ...managed, name: 'feature' }
const personal = ['switch', '-c', 'personal']
const advance = [...commit, '--allow-empty', '-m', 'Advance']

test.each([
  ['managed worktree branch', managed, personal, 'personal'],
  ['ordinary worktree branch', named, personal, 'personal'],
  ['ordinary worktree head', named, advance, 'feature'],
  ['project branch', { _tag: 'Current' }, personal, 'personal'],
  ['project head', { _tag: 'Current' }, advance, 'main'],
] as const)('rejects a changed %s during participant preparation', (_, checkout, args, expected) =>
  run(
    Effect.gen(function* () {
      let change = Effect.void

      const { creation, source, request, threads, database, execution } = yield* placement({
        beforeCheckout: () => change,
      })

      yield* threads.deletions.remove(source, yield* threads.deletions.snapshot(source), null)

      const conversation = yield* creation.create({ ...request, checkout })

      yield* Stream.runDrain(execution.follow({ id: conversation, after: 0, resume: false }))

      const { cwd } = Option.getOrThrow(yield* threads.find(conversation))
      const addition = reviewer(conversation)

      change = git(cwd, args).pipe(Effect.orDie, Effect.asVoid)

      const result = yield* creation.addParticipant(addition).pipe(Effect.result)

      expect((yield* readCheckout(cwd)).branch).toBe(expected)
      expect(result).toMatchObject({ _tag: 'Failure', failure: { reason: 'WorktreeConflict' } })
      expect(threadIds(database)).toEqual([{ id: conversation }])
      expect(yield* threads.participants.prepare(addition)).toMatchObject({ _tag: 'New' })
    }),
  ),
)

test('rejects replacement of a checkout with an identical copy during participant preparation', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const { creation, source, database } = yield* placement({
        beforeCheckout: (project) =>
          fs
            .rename(project, project + '-original')
            .pipe(Effect.andThen(fs.copy(project + '-original', project)), Effect.orDie),
      })

      const result = yield* creation.addParticipant(reviewer(source)).pipe(Effect.result)

      expect(result).toMatchObject({ _tag: 'Failure', failure: { reason: 'WorktreeConflict' } })
      expect(threadIds(database)).toEqual([{ id: source }])
    }),
  ))

test('creates an idle independent participant using fresh instructions from the same linked checkout', () =>
  run(
    Effect.gen(function* () {
      const { creation, project, provider, request, threads, fs, execution, database, authority } =
        yield* placement()

      const conversation = yield* creation.create({
        ...request,
        account: 'work',
        checkout: { _tag: 'NewWorktree', base: 'main', name: 'feature' },
      })

      yield* Stream.runDrain(execution.follow({ id: conversation, after: 0, resume: false }))

      yield* makeCoordination(database).group({
        project,
        action: 'create',
        threads: [conversation],
        name: 'API',
      })

      const { cwd } = Option.getOrThrow(yield* threads.find(conversation))

      yield* fs.writeFileString(join(cwd, 'AGENTS.md'), 'Read the service contract.')

      yield* fs.writeFileString(join(project, 'AGENTS.md'), 'This is the main checkout.')

      const published = new Set<ThreadId>()

      yield* execution.changes.subscribeRelated((changed, change) => {
        if (change === 'Interactive') {
          published.add(changed)
        }

        return true
      })

      const origin = yield* execution.changes.subscribe(conversation)
      const id = yield* creation.addParticipant(reviewer(conversation))

      yield* origin.interactive

      expect(published.has(id)).toBe(true)
      expect(published.has(key)).toBe(false)

      const services = yield* Layer.build(
        localWorkspace(database, authority).pipe(Layer.provide(residentDatabaseWorkers(database))),
      )

      const reader = Context.get(services, WorkspaceReader)
      const listed = yield* reader.readWorkspace()
      const detail = yield* reader.GetThread({ id })

      expect(listed.threads.find((row) => row.id === id)).toMatchObject({
        title: 'API reviewer',
        project,
        status: 'Idle',
      })

      expect(detail).toMatchObject({
        title: 'API reviewer',
        project,
        status: 'Idle',
        sequence: 0,
        timeline: [],
      })

      expect(detail.group).toBeUndefined()
      expect(detail.startup).toBeUndefined()

      const saved = Option.getOrThrow(yield* threads.read(id))

      expect(saved).toMatchObject({
        cwd,
        project,
        model: 'stub',
        thinking: 'low',
        speed: 'fast',
        account: null,
        coordinator: null,
        sideChat: null,
        inherited: null,
        readOnly: false,
      })

      expect(saved.systemPrompt).toContain('Read the service contract.')
      expect(saved.systemPrompt).not.toContain('This is the main checkout.')
      expect(yield* readCheckout(cwd)).toEqual({ git: true, branch: 'feature' })
      expect(yield* readCheckout(project)).toEqual({ git: true, branch: 'main' })
      expect(provider.requests.map(({ threadId }) => threadId)).toEqual([conversation])
    }),
  ))

test('retries the original definition concurrently and after restart without undoing edits', () =>
  run(
    Effect.gen(function* () {
      const scenario = yield* placement()
      const { creation, source, threads, database, authority, project, provider } = scenario
      const request = { ...reviewer(source), account: 'work' }
      const add = creation.addParticipant(request)

      const [id, concurrent] = yield* Effect.all([add, add], { concurrency: 2 })

      expect(concurrent).toBe(id)
      expect(id).not.toBe(request.id)

      expect(Option.getOrThrow(yield* threads.read(id))).toMatchObject({
        cwd: project,
        account: 'work',
      })

      yield* threads.organization.rename(id, 'User title')

      yield* threads.updateSettings(id, {
        model: 'stub',
        thinking: 'low',
        speed: 'standard',
        account: null,
      })

      const reopened = yield* restart(scenario)

      expect(yield* reopened.addParticipant(request)).toBe(id)

      const other = yield* createThread(database, project)

      for (const changed of [
        { conversation: other },
        { title: 'User title' },
        { model: 'other' },
        { thinking: 'high' },
        { speed: 'standard' },
        { account: 'other' },
      ]) {
        const refusal = yield* reopened.addParticipant({ ...request, ...changed }).pipe(Effect.flip)

        expect(refusal.reason).toBe('InvalidInput')
      }

      const reader = yield* WorkspaceReader.pipe(
        Effect.provide(localWorkspace(database, authority)),
      )

      expect((yield* reader.GetThread({ id })).title).toBe('User title')

      expect(Option.getOrThrow(yield* threads.find(id))).toMatchObject({
        speed: 'standard',
        account: null,
      })

      expect(provider.requests).toEqual([])
    }),
  ))

test('confirms a saved addition after collaboration, archive or project changes without allowing new writes', () =>
  run(
    Effect.gen(function* () {
      const { creation, source, database, threads, project } = yield* placement()
      const request = reviewer(source)
      const add = creation.addParticipant(request)
      const saved = yield* add

      const fresh = creation.addParticipant({
        ...request,
        id: ThreadId.make('0321bace-ceb8-41c6-abb2-56b29505ec02'),
      })

      yield* setCollaboration(database, false)

      expect(yield* add).toBe(saved)
      expect((yield* Effect.flip(fresh)).reason).toBe('Unauthorized')

      yield* setCollaboration(database, true)

      yield* threads.archives.archive(source, 1)

      expect(yield* add).toBe(saved)
      expect((yield* Effect.flip(fresh)).reason).toBe('Archived')

      yield* threads.archives.unarchive(source)

      yield* threads.removeProject(project, 2)

      expect(yield* add).toBe(saved)
      expect((yield* Effect.flip(fresh)).reason).toBe('Unauthorized')
      expect(yield* threads.hasProject(project)).toBe(false)
    }),
  ))

test('rejects invalid choices or a read-only workspace without creating a thread', () =>
  run(
    Effect.gen(function* () {
      const { creation, source, database } = yield* placement()
      const request = reviewer(source)
      const preview = yield* Effect.provide(ThreadCreation, ThreadCreation.readOnly)

      expect((yield* preview.addParticipant(request).pipe(Effect.flip)).reason).toBe('ReadOnly')

      for (const [changed, reason] of [
        [{ title: '  ' }, 'InvalidInput'],
        [{ model: 'unknown' }, 'InvalidSettings'],
        [{ thinking: 'high' }, 'InvalidSettings'],
        [{ speed: 'instant' }, 'InvalidSettings'],
        [{ account: 'personal' }, 'InvalidAccount'],
      ] as const) {
        const refusal = yield* creation.addParticipant({ ...request, ...changed }).pipe(Effect.flip)

        expect(refusal.reason).toBe(reason)
      }

      expect(threadIds(database)).toEqual([{ id: source }])
    }),
  ))

test('honors coordination revoked while preparing instructions', () =>
  run(
    Effect.gen(function* () {
      const preparing = yield* Deferred.make<void>()
      const proceed = yield* Deferred.make<void>()

      const { creation, database, source } = yield* placement({
        beforeCheckout: () =>
          Deferred.succeed(preparing, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
      })

      const add = creation.addParticipant(reviewer(source))
      const pending = yield* Effect.forkChild(add.pipe(Effect.flip))

      yield* Deferred.await(preparing)

      yield* setCollaboration(database, false)

      yield* Deferred.succeed(proceed, undefined)

      expect((yield* Fiber.join(pending)).reason).toBe('Unauthorized')
      expect(threadIds(database)).toEqual([{ id: source }])
    }),
  ))
