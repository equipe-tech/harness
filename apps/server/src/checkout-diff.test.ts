import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { Effect, FileSystem, Stream } from 'effect'

import { checkoutPatches, readCheckoutDiff } from './checkout-diff.ts'
import { git } from './git-checkout.ts'
import { commit, repository } from './pull-request.fixture.ts'
import { run } from './scenario.test-utils.ts'

test('keeps the tracked diff when the raw separator spans two chunks', async () => {
  const stdout = Stream.make(
    Buffer.from(':100644 100644 1234567 89abcde M\0a.txt\0'),
    Buffer.from('\0diff --git a/a.txt b/a.txt\n@@ -1 +1 @@\n-old\n+new\n'),
  )

  expect(await checkoutPatches().tracked(Stream.toAsyncIterable(stdout))).toEqual({
    total: 1,
    files: [
      {
        path: 'a.txt',
        state: 'Modified',
        additions: 1,
        deletions: 1,
        patch: '@@ -1 +1 @@\n-old\n+new',
      },
    ],
  })
})

test('keeps the counts and surrounding patches when a tracked file exceeds the Git output limit', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped()
      const cwd = yield* repository(join(root, 'project'))
      const write = (name: string, text: string) => fs.writeFileString(join(cwd, name), text)

      yield* write('middle.txt', 'old\n')

      yield* write('old name', 'one\ntwo\nthree\nfour\n')

      yield* git(cwd, ['add', '.'])

      yield* commit(cwd, 'files')

      yield* git(cwd, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])

      yield* write('a.txt', 'first\n')

      yield* write('middle.txt', 'abcde0123456789\n'.repeat(600_000))

      yield* git(cwd, ['mv', 'old name', 'z.txt'])

      yield* write('z.txt', 'one\ntwo\nthree\nfive\n')

      yield* git(cwd, ['add', '.'])

      const { files, total } = yield* readCheckoutDiff(cwd, 'origin', undefined)

      expect(total).toBe(3)

      expect(files).toEqual([
        {
          path: 'a.txt',
          state: 'Added',
          additions: 1,
          deletions: 0,
          patch: '@@ -0,0 +1 @@\n+first',
        },
        {
          path: 'middle.txt',
          state: 'Modified',
          additions: 600_000,
          deletions: 1,
          patch: null,
        },
        {
          path: 'z.txt',
          previousPath: 'old name',
          state: 'Renamed',
          additions: 1,
          deletions: 1,
          patch: '@@ -1,4 +1,4 @@\n one\n two\n three\n-four\n+five',
        },
      ])
    }),
  ))

test('counts a split oversized line and keeps the following lines and files in sync', async () => {
  const stdout = Stream.make(
    Buffer.from(
      ':000000 100644 0000000 1234567 A\0a.txt\0:000000 100644 0000000 89abcde A\0z.txt\0\0',
    ),
    Buffer.from('diff --git a/a.txt b/a.txt\n@@ -0,0 +1,2 @@\n+'),
    Buffer.from('x'.repeat(1_210_000)),
    Buffer.from('\n+next\ndiff --git a/z.txt b/z.txt\n@@ -0,0 +1 @@\n+last\n'),
  )

  expect(await checkoutPatches().tracked(Stream.toAsyncIterable(stdout))).toEqual({
    total: 2,
    files: [
      { path: 'a.txt', state: 'Added', additions: 2, deletions: 0, patch: null },
      {
        path: 'z.txt',
        state: 'Added',
        additions: 1,
        deletions: 0,
        patch: '@@ -0,0 +1 @@\n+last',
      },
    ],
  })
})

test('skips patches that exceed the combined budget but keeps a later small patch', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped()
      const cwd = yield* repository(join(root, 'project'))
      const line = '界'.repeat(350_000)

      yield* fs.writeFileString(join(cwd, '0.txt'), 'x'.repeat(410_000))

      for (let index = 1; index <= 9; index++) {
        yield* fs.writeFileString(join(cwd, `${index}.txt`), `${line}\n`)
      }

      yield* fs.writeFileString(join(cwd, 'z.txt'), 'last\n')

      yield* git(cwd, ['add', '.'])

      yield* fs.writeFileString(join(cwd, 'draft.txt'), 'd'.repeat(250_000) + '\n')

      const { files, total } = yield* readCheckoutDiff(cwd, 'origin', undefined)

      expect(total).toBe(12)
      expect(files[0]?.patch).toBeNull()
      expect(files[5]?.patch?.length).toBe(350_015)

      expect(files[6]).toEqual({
        path: '6.txt',
        state: 'Added',
        additions: 1,
        deletions: 0,
        patch: null,
      })

      expect(files[10]?.patch).toBe('@@ -0,0 +1 @@\n+last')

      expect(files[11]).toEqual({
        path: 'draft.txt',
        state: 'Added',
        additions: 1,
        deletions: 0,
        patch: null,
      })
    }),
  ))

test('compares committed, local and untracked work with the default branch', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-diff-' })
      const cwd = yield* repository(join(root, 'project'))
      const write = (name: string, text: string) => fs.writeFileString(join(cwd, name), text)

      yield* write('link', 'file\n')

      yield* write('old name.txt', 'one\ntwo\nthree\n')

      yield* write('totais ação.ts', 'a\nb\n')

      yield* write('data.bin', '\0one')

      yield* git(cwd, ['add', '.'])

      yield* commit(cwd, 'files')

      yield* git(cwd, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])

      yield* git(cwd, ['switch', '--quiet', '-c', 'feat/totals'])

      yield* write('totais ação.ts', 'a\nc\n')

      yield* git(cwd, ['commit', '--quiet', '-am', 'change'])

      yield* git(cwd, ['mv', 'old name.txt', 'new name.txt'])

      yield* write('data.bin', '\0two')

      yield* fs.remove(join(cwd, 'link'))

      yield* fs.symlink('data.bin', join(cwd, 'link'))

      yield* write('draft.md', '--- title\n+++ body\n')

      const { base, files, total } = yield* readCheckoutDiff(cwd, 'origin', undefined)

      expect({ base, total }).toEqual({ base: 'main', total: 5 })

      const binary = { state: 'Modified', additions: 0, deletions: 0, patch: null } as const

      expect(files).toEqual([
        { path: 'data.bin', ...binary },
        { path: 'link', ...binary },
        { ...binary, path: 'new name.txt', previousPath: 'old name.txt', state: 'Renamed' },
        {
          path: 'totais ação.ts',
          state: 'Modified',
          additions: 1,
          deletions: 1,
          patch: '@@ -1,2 +1,2 @@\n a\n-b\n+c',
        },
        {
          path: 'draft.md',
          state: 'Added',
          additions: 2,
          deletions: 0,
          patch: '@@ -0,0 +1,2 @@\n+--- title\n++++ body',
        },
      ])
    }),
  ))

test('keeps every patch with its own file when a tracked file was rewritten with the same content', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-diff-' })
      const cwd = yield* repository(join(root, 'project'))
      const write = (name: string, text: string) => fs.writeFileString(join(cwd, name), text)
      const quoted = 'say "ação"\t\\ \u007f.txt'

      yield* git(cwd, ['config', 'core.fileMode', 'true'])

      yield* git(cwd, ['config', 'diff.noprefix', 'true'])

      for (const name of ['a.txt', 'b.txt', 'c.sh', quoted]) {
        yield* write(name, 'same\n')
      }

      yield* git(cwd, ['add', '.'])

      yield* commit(cwd, 'files')

      yield* git(cwd, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])

      yield* write('a.txt', 'same\n')

      yield* fs.utimes(join(cwd, 'a.txt'), 1, 1)

      yield* write('b.txt', 'changed\n')

      yield* fs.chmod(join(cwd, 'c.sh'), 0o755)

      yield* write(quoted, 'quoted\n')

      const { files, total } = yield* readCheckoutDiff(cwd, 'origin', undefined)

      expect(files).toEqual([
        {
          path: 'b.txt',
          state: 'Modified',
          additions: 1,
          deletions: 1,
          patch: '@@ -1 +1 @@\n-same\n+changed',
        },
        { path: 'c.sh', state: 'Modified', additions: 0, deletions: 0, patch: null },
        {
          path: quoted,
          state: 'Modified',
          additions: 1,
          deletions: 1,
          patch: '@@ -1 +1 @@\n-same\n+quoted',
        },
      ])

      expect(total).toBe(3)
    }),
  ))

test('keeps the patches of two renames whose joined names read the same', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-diff-' })
      const cwd = yield* repository(join(root, 'project'))

      yield* fs.makeDirectory(join(cwd, 'x b'))

      yield* fs.writeFileString(join(cwd, 'x'), 'one\ntwo\nthree\nfour\n')

      yield* fs.writeFileString(join(cwd, 'x b', 'y'), 'red\ngreen\nblue\nblack\n')

      yield* git(cwd, ['add', '.'])

      yield* commit(cwd, 'files')

      yield* git(cwd, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])

      yield* fs.makeDirectory(join(cwd, 'y b'))

      yield* git(cwd, ['mv', 'x', 'y b/z'])

      yield* git(cwd, ['mv', 'x b/y', 'z'])

      yield* fs.writeFileString(join(cwd, 'y b', 'z'), 'one\ntwo\nthree\nfive\n')

      yield* fs.writeFileString(join(cwd, 'z'), 'red\ngreen\nblue\nwhite\n')

      const { files } = yield* readCheckoutDiff(cwd, 'origin', undefined)
      const counts = { state: 'Renamed', additions: 1, deletions: 1 } as const

      expect(files).toEqual([
        {
          ...counts,
          path: 'y b/z',
          previousPath: 'x',
          patch: '@@ -1,4 +1,4 @@\n one\n two\n three\n-four\n+five',
        },
        {
          ...counts,
          path: 'z',
          previousPath: 'x b/y',
          patch: '@@ -1,4 +1,4 @@\n red\n green\n blue\n-black\n+white',
        },
      ])
    }),
  ))

test('keeps the patches of two names that are not valid UTF-8', () =>
  run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-diff-' })
      const cwd = yield* repository(join(root, 'project'))
      const first = yield* git(cwd, ['hash-object', '-w', '--stdin'], 'ação\n')
      const second = yield* git(cwd, ['hash-object', '-w', '--stdin'], 'second\n')

      yield* git(
        cwd,
        ['update-index', '--index-info'],
        `100644 ${first}\t"\\376.txt"\n100644 ${second}\t"\\377.txt"\n`,
      )

      yield* commit(cwd, 'files')

      yield* git(cwd, ['update-ref', 'refs/remotes/origin/main', 'HEAD'])

      yield* git(cwd, ['read-tree', 'HEAD~1'])

      const { files } = yield* readCheckoutDiff(cwd, 'origin', undefined)

      expect(files.map(({ state, patch }) => ({ state, patch }))).toEqual([
        { state: 'Deleted', patch: '@@ -1 +0,0 @@\n-ação' },
        { state: 'Deleted', patch: '@@ -1 +0,0 @@\n-second' },
      ])
    }),
  ))
