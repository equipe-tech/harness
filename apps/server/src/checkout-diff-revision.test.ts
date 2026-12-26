import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem } from 'effect'
import { TestClock } from 'effect/testing'

import { readCheckoutChanges } from './checkout-changes.ts'
import { git } from './git-checkout.ts'
import {
  commit,
  fakeGitHub,
  follow,
  push,
  repository,
  scenario,
  server,
  start,
} from './pull-request.fixture.ts'
import { run } from './scenario.test-utils.ts'

const comparison = { remote: 'origin', observedDefault: undefined }

test('publishes local revisions for a move and a rewrite with the same totals', () =>
  scenario(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { project, database, thread } = yield* server()
      const id = yield* thread(project)

      yield* fs.writeFileString(join(project, 'first.ts'), 'one\n')

      yield* git(project, ['add', 'first.ts'])

      const { service, changes } = yield* start(database, fakeGitHub(), yield* makeThreadAuthority)
      const overview = yield* follow(service.watch(id))
      const totals = { total: 1, additions: 1, deletions: 0, ahead: 0 }

      yield* overview.next

      yield* TestClock.adjust('1 second')

      const plain = yield* overview.until((entry) => entry.changes !== null)

      expect(plain.diffRevision).toBeNull()

      const panel = yield* follow(service.watch(id, true))

      const read = (previous?: string) =>
        Effect.gen(function* () {
          const value = yield* panel.until(
            (entry) => typeof entry.diffRevision === 'string' && entry.diffRevision !== previous,
          )

          const revision = value.diffRevision ?? ''

          expect(revision).not.toBe('')
          expect(value.changes).toMatchObject(totals)

          const { files } = yield* service.checkoutFiles(id)

          return { revision, path: files[0]?.path, patch: files[0]?.patch }
        })

      yield* panel.next

      yield* TestClock.adjust('3 seconds')

      const first = yield* read()

      expect(first).toMatchObject({ path: 'first.ts', patch: '@@ -0,0 +1 @@\n+one' })

      yield* git(project, ['mv', 'first.ts', 'second.ts'])

      changes.publish(id, 'Durable')

      yield* TestClock.adjust('3 seconds')

      const moved = yield* read(first.revision)

      expect(moved).toMatchObject({ path: 'second.ts', patch: '@@ -0,0 +1 @@\n+one' })

      yield* fs.writeFileString(join(project, 'second.ts'), 'two\n')

      yield* TestClock.adjust('16 seconds')

      const edited = yield* read(moved.revision)

      expect(edited).toMatchObject({ path: 'second.ts', patch: '@@ -0,0 +1 @@\n+two' })

      expect(new Set([first.revision, moved.revision, edited.revision]).size).toBe(3)
    }),
  ))

test('distinguishes unstaged and nested untracked edits even at the same size and mtime', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-revision-' })
      const cwd = yield* repository(join(root, 'project'))
      const nested = join(cwd, 'nested')
      const tracked = join(cwd, 'tracked.txt')
      const draft = join(nested, 'draft.txt')

      const write = (path: string, value: string) =>
        fs.writeFileString(path, value).pipe(Effect.andThen(fs.utimes(path, 1, 1)))

      yield* fs.makeDirectory(nested)

      yield* write(draft, 'one\n')

      yield* write(tracked, 'original\n')

      yield* git(cwd, ['add', 'tracked.txt'])

      yield* write(tracked, 'one\n')

      const read = readCheckoutChanges(nested, comparison).pipe(
        Effect.map((changes) => changes?.diffRevision),
      )

      const first = yield* read

      expect(yield* read).toBe(first)

      yield* write(tracked, 'two\n')

      const second = yield* read

      expect(second).not.toBe(first)

      yield* write(draft, 'two\n')

      expect(yield* read).not.toBe(second)
    }),
  ))

test('tracks the amended head and effective default base, not unrelated refs', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-revision-' })
      const cwd = yield* repository(join(root, 'project'))

      yield* git(cwd, ['switch', '-c', 'feat/topic'])

      yield* commit(cwd, 'change')

      const read = readCheckoutChanges(cwd, comparison)
      const original = yield* read

      yield* git(cwd, ['commit', '--amend', '--allow-empty', '-m', 'amended'])

      const amended = yield* read

      expect(original).toMatchObject({ total: 0, ahead: 1 })
      expect(amended).toMatchObject({ total: 0, ahead: 1 })
      expect(amended?.diffRevision).not.toBe(original?.diffRevision)

      yield* push(cwd, 'other')

      expect((yield* read)?.diffRevision).toBe(amended?.diffRevision)

      yield* push(cwd, 'main')

      const rebased = yield* read

      expect(rebased?.diffRevision).not.toBe(amended?.diffRevision)
      expect(rebased).toMatchObject({ total: 0, ahead: 0 })
    }),
  ))
