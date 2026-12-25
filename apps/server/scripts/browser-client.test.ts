import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { stageCompressedCopies } from './browser-client.ts'

test('stages gzip copies of text files from 64 KiB', async () => {
  const client = await mkdtemp(join(tmpdir(), 'harness-staged-client-'))

  try {
    for (const [path, size] of [
      ['below.css', 65_535],
      ['exact.css', 65_536],
      ['above.js', 65_537],
      ['above.woff2', 65_537],
    ] as const) {
      await Bun.write(join(client, path), 'a'.repeat(size))
    }

    await stageCompressedCopies(client)

    const staged = [...new Bun.Glob('*.gz').scanSync({ cwd: client })].toSorted()

    const exact = await Bun.file(join(client, 'exact.css.gz')).bytes()

    expect(staged).toEqual(['above.js.gz', 'exact.css.gz'])
    expect(new TextDecoder().decode(Bun.gunzipSync(exact))).toBe('a'.repeat(65_536))
  } finally {
    await rm(client, { recursive: true, force: true })
  }
})
