import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, FileSystem } from 'effect'
import { TestClock } from 'effect/testing'

import { readCheckoutSnapshot } from './checkout-changes.ts'
import { checkoutDiffRevision } from './checkout-diff-revision.ts'
import { readCheckoutDiff } from './checkout-diff.ts'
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

const readRevision = (cwd: string) =>
  Effect.gen(function* () {
    const snapshot = yield* readCheckoutSnapshot(cwd)

    if (!snapshot) {
      return yield* Effect.die('Expected checkout status')
    }

    return {
      ...snapshot.changes,
      diffRevision: yield* checkoutDiffRevision(cwd, comparison, snapshot),
    }
  })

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

      const passing = TestClock.adjust('200 millis').pipe(
        Effect.andThen(TestClock.withLive(Effect.sleep('10 millis'))),
        Effect.forever,
      )

      const read = (previous?: string) =>
        Effect.gen(function* () {
          const value = yield* panel
            .until(
              (entry) => typeof entry.diffRevision === 'string' && entry.diffRevision !== previous,
            )
            .pipe(Effect.raceFirst(passing))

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

      const read = readRevision(nested).pipe(Effect.map((changes) => changes?.diffRevision))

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

      const read = readRevision(cwd)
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

test('refreshes the short submodule patch on consecutive unstaged commits', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped()
      const cwd = yield* repository(join(root, 'project'))
      const child = yield* repository(join(cwd, 'child'))

      yield* git(cwd, ['add', 'child'])

      yield* commit(cwd, 'track submodule')

      const read = (label: string) =>
        Effect.gen(function* () {
          const head = yield* commit(child, label)
          const changes = yield* readRevision(cwd)
          const patch = yield* readCheckoutDiff(cwd, 'origin', undefined)

          expect(patch.files[0]?.patch).toContain('+Subproject commit ' + head)

          return changes?.diffRevision
        })

      const first = yield* read('first')

      expect(yield* read('second')).not.toBe(first)
    }),
  ))

test('ignores branch labels and accounts for effective diff attributes', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped()
      const cwd = yield* repository(join(root, 'project'))

      yield* fs.writeFileString(join(cwd, 'tracked.txt'), 'first\n')

      yield* git(cwd, ['add', 'tracked.txt'])

      yield* git(cwd, ['switch', '-c', 'feat/first'])

      const read = readRevision(cwd)
      const before = yield* read

      yield* git(cwd, ['branch', '-m', 'feat/second'])

      expect((yield* read)?.diffRevision).toBe(before?.diffRevision)

      yield* fs.writeFileString(join(cwd, '.git', 'info', 'attributes'), 'tracked.txt -diff\n')

      expect((yield* read)?.diffRevision).not.toBe(before?.diffRevision)
    }),
  ))

test('ignores edits to untracked files beyond the tracked patch slots but counts new paths', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped()
      const cwd = yield* repository(join(root, 'project'))
      const content = yield* git(cwd, ['hash-object', '-w', '--stdin'], 'a\n')

      const entries = Array.from(
        { length: 300 },
        (_, index) => `100644 ${content}\tfile-${index}\n`,
      )

      yield* git(cwd, ['update-index', '--index-info'], entries.join(''))

      yield* git(cwd, ['checkout-index', '-a'])

      const draft = join(cwd, 'draft.txt')
      const read = readRevision(cwd)

      yield* fs.writeFileString(draft, 'one')

      const first = yield* read

      yield* fs.writeFileString(draft, 'changed')

      expect((yield* read).diffRevision).toBe(first.diffRevision)

      yield* fs.writeFileString(join(cwd, 'new.txt'), 'new')

      expect((yield* read).diffRevision).not.toBe(first.diffRevision)
    }),
  ))
