import { expect, test } from 'bun:test'
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parsePatch } from '../codex-patch/patch-parser.ts'
import { commitPatch } from './patch-commit.ts'
import { planPatch } from './patch-plan.ts'

const plan = (root: string, body: string) =>
  planPatch(
    parsePatch(`*** Begin Patch\n${body}\n*** End Patch`),
    root,
    new AbortController().signal,
  )

const withRoot = async (exercise: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), 'harness-patch-rollback-'))

  try {
    await exercise(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('restores the first file in place when the second write fails', () =>
  withRoot(async (root) => {
    const first = join(root, 'first.txt')
    const second = join(root, 'second.txt')

    await writeFile(first, 'original\n')

    const inode = (await lstat(first)).ino

    const patch = await plan(
      root,
      '*** Update File: first.txt\n@@\n-original\n+replacement\n*** Add File: second.txt\n+never installed',
    )

    await writeFile(second, 'external\n')

    await expect(commitPatch(patch)).rejects.toThrow(/Patch failed: .*second\.txt/)

    expect(await readFile(first, 'utf8')).toBe('original\n')

    expect(await readFile(second, 'utf8')).toBe('external\n')

    expect((await lstat(first)).ino).toBe(inode)

    expect((await readdir(root)).sort()).toEqual(['first.txt', 'second.txt'])
  }))

test('restores a file replaced by a directory when a later write fails', () =>
  withRoot(async (root) => {
    const parent = join(root, 'parent')

    await writeFile(parent, 'original\n', { mode: 0o600 })

    const original = await lstat(parent)

    const patch = await plan(
      root,
      '*** Delete File: parent\n*** Add File: parent/child\n+created\n*** Add File: blocked\n+never installed',
    )

    await writeFile(join(root, 'blocked'), 'external\n')

    await expect(commitPatch(patch)).rejects.toThrow(/Patch failed: .*blocked/)

    expect(await readFile(parent, 'utf8')).toBe('original\n')

    const restored = await lstat(parent)

    expect(restored.ino).toBe(original.ino)
    expect(restored.mode & 0o777).toBe(0o600)

    expect((await readdir(root)).sort()).toEqual(['blocked', 'parent'])
  }))

test('rejects a substituted ancestor without writing through it', () =>
  withRoot(async (root) => {
    const parent = join(root, 'parent')
    const parked = join(root, 'parked')
    const other = join(root, 'other')

    await mkdir(parent)

    await mkdir(other)

    await writeFile(join(parent, 'fixture'), 'old\n')

    await writeFile(join(other, 'fixture'), 'victim\n')

    const patch = await plan(
      root,
      '*** Update File: parent/fixture\n@@\n-old\n+new\n*** Add File: parent/new\n+private',
    )

    await rename(parent, parked)

    await symlink(other, parent)

    await expect(commitPatch(patch)).rejects.toThrow(/Filesystem identity changed/)

    expect(await readFile(join(parked, 'fixture'), 'utf8')).toBe('old\n')

    expect(await readFile(join(other, 'fixture'), 'utf8')).toBe('victim\n')

    expect(await readdir(other)).toEqual(['fixture'])
  }))
