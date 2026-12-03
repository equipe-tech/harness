import { expect, test } from 'bun:test'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { commitPatch } from './patch-commit.ts'

test('restores the first file and clears staging when the second install fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harness-patch-rollback-'))

  const first = join(root, 'first.txt')
  const missing = join(root, 'missing.txt')

  try {
    await writeFile(first, 'original\n')

    await expect(
      commitPatch({
        directories: new Map(),
        changes: [
          { kind: 'write', path: first, mode: undefined, contents: 'replacement\n', existed: true },
          {
            kind: 'write',
            path: missing,
            mode: undefined,
            contents: 'never installed\n',
            existed: true,
          },
        ],
      }),
    ).rejects.toThrow(/Patch failed: .*missing\.txt/)

    expect(await readFile(first, 'utf8')).toBe('original\n')

    expect(await readdir(root)).toEqual(['first.txt'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
