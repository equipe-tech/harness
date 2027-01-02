import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { ThreadId } from '@harness/contracts/ids'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Option } from 'effect'

import { scriptedProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { ownedCheckout } from './checkout-recovery.fixture.ts'
import { git } from './git-checkout.ts'
import { archivedAndCleaned, run, serve } from './scenario.test-utils.ts'
import { ThreadArchive, threadArchiveLayer } from './thread-archive.ts'
import { ThreadExecution } from './thread-execution.ts'
import { WorkspaceMaintenance } from './workspace-maintenance.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'

const checkout = Effect.gen(function* () {
  const scenario = yield* ownedCheckout
  const { threads, id, recovery, root, cwd } = scenario
  const thread = { ...Option.getOrThrow(yield* threads.find(id)), id }
  const moved = join(root, 'moved')
  const admin = yield* git(cwd, ['rev-parse', '--absolute-git-dir'])
  const registration = join(admin, 'gitdir')

  yield* recovery.ensure(thread)

  const reconnect = Effect.gen(function* () {
    const { revision } = yield* recovery.inspect(thread)

    yield* recovery.repair(thread, { id, revision, action: { _tag: 'Reconnect', path: moved } })
  })

  return { ...scenario, thread, moved, reconnect, registration }
})

test('rejects another branch at the same commit and a replacement checkout of the same branch', async () => {
  await run(
    Effect.gen(function* () {
      const { project, cwd, moved, reconnect, threads, id } = yield* checkout

      yield* git(project, ['worktree', 'remove', cwd])

      yield* git(project, ['worktree', 'add', '-b', 'other', moved])

      expect((yield* Effect.flip(reconnect)).reason).toBe('WorktreeConflict')

      yield* git(moved, ['switch', 'fix/answer'])

      expect((yield* Effect.flip(reconnect)).reason).toBe('WorktreeConflict')
      expect(Option.getOrThrow(yield* threads.find(id)).cwd).toBe(cwd)
    }),
  )
})

test('rejects a copied pointer to the original registration even when its branch matches', async () => {
  await run(
    Effect.gen(function* () {
      const { fs, cwd, moved, project, reconnect, registration } = yield* checkout
      const original = join(project, 'elsewhere')

      yield* fs.rename(cwd, original)

      yield* fs.makeDirectory(moved)

      yield* fs.copyFile(join(original, '.git'), join(moved, '.git'))

      expect((yield* Effect.flip(reconnect)).reason).toBe('WorktreeConflict')
      expect(yield* fs.readFileString(registration)).toBe(join(cwd, '.git') + '\n')
    }),
  )
})

test('a reserved move leaves Git untouched and a failed catalog update restores the registration', async () => {
  await run(
    Effect.gen(function* () {
      const { database, fs, threads, id, thread, cwd, moved, registration, reconnect } =
        yield* checkout

      yield* fs.rename(cwd, moved)

      const { model, thinking, speed, systemPrompt } = thread
      const occupant = yield* threads.create({ model, thinking, speed, systemPrompt, cwd: moved })
      const original = yield* fs.stat(registration)

      expect((yield* Effect.flip(reconnect)).reason).toBe('WorktreeConflict')
      expect((yield* fs.stat(registration)).ino).toEqual(original.ino)
      expect(yield* fs.readFileString(registration)).toBe(join(cwd, '.git') + '\n')

      yield* threads.deletions.remove(occupant, [{ id: occupant, sequence: 0 }], null)

      using db = new Database(database)

      db.run(`CREATE TRIGGER reject_move BEFORE UPDATE ON worktree_revisions
        BEGIN SELECT RAISE(ABORT, 'refused'); END`)

      expect((yield* Effect.flip(reconnect)).reason).toBe('WorktreeConflict')
      expect(yield* fs.readFileString(registration)).toBe(join(cwd, '.git') + '\n')
      expect(Option.getOrThrow(yield* threads.find(id)).cwd).toBe(cwd)

      db.run('DROP TRIGGER reject_move')

      yield* reconnect

      expect(yield* fs.readFileString(registration)).toBe(join(moved, '.git') + '\n')
      expect(Option.getOrThrow(yield* threads.find(id)).cwd).toBe(moved)
    }),
  )
})

test('reconnects an archived family after a Git move without activating it or bypassing reclaim', async () => {
  await run(
    Effect.gen(function* () {
      const { database, catalog, reclaim, threads, project, cwd, moved, id } = yield* checkout
      const worker = ThreadId.make('worker')
      const execution = yield* serve(database, scriptedProvider([]))

      const services = yield* Layer.build(
        Layer.merge(
          WorkspaceMaintenance.layer(execution.authority),
          threadArchiveLayer(execution.authority),
        ).pipe(Layer.provide([catalog, reclaim, Layer.succeed(ThreadExecution, execution)])),
      )

      const maintenance = Context.get(services, WorkspaceMaintenance)

      yield* threads.prepareWorker(worker, id)

      yield* threads.archives.archive(id, 42)

      yield* git(project, ['worktree', 'move', cwd, moved])

      const { revision } = yield* maintenance.inspect(id)

      const repair = maintenance.repair({
        id,
        revision,
        action: { _tag: 'Reconnect', path: moved },
      })

      const saved = Option.getOrThrow(yield* threads.storage.latest(cwd))

      yield* threads.archives.recordReclaim(saved)

      expect((yield* Effect.flip(repair)).reason).toBe('Archived')

      yield* threads.archives.forgetReclaim(cwd)

      yield* repair

      for (const member of [id, worker]) {
        expect(Option.getOrThrow(yield* threads.find(member))).toMatchObject({
          cwd: moved,
          archivedAt: 42,
        })
      }

      yield* Context.get(services, ThreadArchive).unarchive(id)

      expect(Option.getOrThrow(yield* threads.find(worker)).archivedAt).toBeNull()
      expect((yield* maintenance.inspect(id)).failure).toBeNull()
    }),
  )
})

test('a renamed project keeps its original managed placement across restart and reclaim', async () => {
  await run(
    Effect.gen(function* () {
      const { catalog, fs, threads, id, project, cwd, root, thread } = yield* checkout
      const renamed = join(root, '..', 'renamed-project')

      const worktrees = (path: string) =>
        path === project ? root : join(root, '..', 'renamed-root')

      const open = (authority: ThreadAuthority) =>
        Layer.build(
          threadArchiveLayer(authority).pipe(
            Layer.provideMerge(worktreeReclaimLayer(worktrees)),
            Layer.provide([catalog, ThreadExecution.readOnly]),
          ),
        )

      const original = Context.get(yield* open(yield* makeThreadAuthority), WorktreeReclaim)

      yield* fs.rename(project, renamed)

      const report = yield* original.recovery.inspect(thread)

      yield* original.recovery.repair(thread, {
        id,
        revision: report.revision,
        action: { _tag: 'Reconnect', path: renamed },
      })

      const services = yield* open(yield* makeThreadAuthority)
      const reclaim = Context.get(services, WorktreeReclaim)
      const archive = Context.get(services, ThreadArchive)
      const saved = { ...Option.getOrThrow(yield* threads.find(id)), id }

      yield* git(renamed, ['worktree', 'remove', cwd])

      yield* reclaim.recovery.ensure(saved)

      expect(yield* git(cwd, ['branch', '--show-current'])).toBe('fix/answer')

      expect(yield* archivedAndCleaned(archive, id)).toEqual({ _tag: 'Removed', path: cwd })

      expect(yield* fs.exists(cwd)).toBe(false)

      yield* archive.unarchive(id)

      expect(yield* git(cwd, ['branch', '--show-current'])).toBe('fix/answer')
    }),
  )
})

test('recovering an appointed or former captain reports that its checkout cannot reconnect', () =>
  run(
    Effect.gen(function* () {
      const { recovery, thread, fs, cwd, moved, id } = yield* checkout

      yield* fs.rename(cwd, moved)

      expect(yield* recovery.inspect(thread)).not.toHaveProperty('reconnectBlocked')

      for (const captain of ['Appointed', 'Former'] as const) {
        const restricted = { ...thread, captain }
        const report = yield* recovery.inspect(restricted)

        expect(report).toMatchObject({ reconnectBlocked: 'Captain' })

        expect(
          yield* recovery
            .repair(restricted, {
              id,
              revision: report.revision,
              action: { _tag: 'Reconnect', path: moved },
            })
            .pipe(Effect.flip),
        ).toMatchObject({ reason: 'WorktreeConflict' })
      }
    }),
  ))
