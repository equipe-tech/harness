import { expect, test } from 'bun:test'
import { mkdtempDisposable } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { stageCompressedCopies } from './browser-client.ts'

test('stages gzip copies of text files from 64 KiB', async () => {
  await using client = await mkdtempDisposable(join(tmpdir(), 'harness-staged-client-'))

  for (const [path, size] of [
    ['below.css', 65_535],
    ['exact.css', 65_536],
    ['above.js', 65_537],
    ['above.woff2', 65_537],
  ] as const) {
    await Bun.write(join(client.path, path), 'a'.repeat(size))
  }

  await stageCompressedCopies(client.path)

  const staged = [...new Bun.Glob('*.gz').scanSync({ cwd: client.path })].toSorted()

  const exact = await Bun.file(join(client.path, 'exact.css.gz')).bytes()

  expect(staged).toEqual(['above.js.gz', 'exact.css.gz'])
  expect(new TextDecoder().decode(Bun.gunzipSync(exact))).toBe('a'.repeat(65_536))
})
