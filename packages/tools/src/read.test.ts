import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'

import { read } from './read.ts'

const readFrom = (workingDirectory: string, offset = 1, limit?: number) =>
  Effect.runPromise(
    read
      .prepare(
        limit === undefined
          ? { path: 'fixture.txt', offset }
          : { path: 'fixture.txt', offset, limit },
      )
      .pipe(
        Effect.flatMap((invoke) =>
          invoke({
            workingDirectory,
            threadId: ThreadId.make('read'),
            runId: RunId.make('run'),
            toolCallId: ToolCallId.make('read'),
          }),
        ),
        Effect.map(Schema.decodeUnknownSync(Schema.String)),
      ),
  )

const withFile = async (contents: string, run: (directory: string) => Promise<void>) => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-read-'))

  try {
    await writeFile(join(directory, 'fixture.txt'), contents)

    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('caps the number of displayed lines and resumes at the omitted line', () =>
  withFile('line\n'.repeat(2000) + 'last\n', async (directory) => {
    const first = await readFrom(directory)

    expect(first).toBe('line\n'.repeat(2000) + '\n[More lines exist. Use offset=2001 to continue.]')

    expect(await readFrom(directory, 2001)).toBe('last\n')
  }))

test('caps UTF-8 output at a complete line and returns the next offset', () => {
  const row = '📘'.repeat(7000) + '\n'

  return withFile(`${row}${row}end`, async (directory) => {
    const first = await readFrom(directory)

    expect(first).toBe(`${row}\n[More lines exist. Use offset=2 to continue.]`)

    expect(await readFrom(directory, 2)).toBe(`${row}end`)
  })
})

test('reports an oversized first line without spilling and can continue past it', () =>
  withFile('📘'.repeat(25_000) + '\nnext\n', async (directory) => {
    expect(await readFrom(directory)).toBe(
      '[Line 1 is 100001 bytes and cannot fit the 50 KiB read limit. Use offset=2 to continue.]',
    )

    expect(await readFrom(directory, 2)).toBe('next\n')
  }))

test('returns a full exact-fit line even when a continuation notice would not fit', () => {
  const line = 'x'.repeat(51_199) + '\n'

  return withFile(`${line}next\n`, async (directory) => {
    expect(await readFrom(directory, 1, 1)).toBe(line)

    expect(await readFrom(directory, 2)).toBe('next\n')
  })
})

test('stops after a bounded window instead of decoding later binary bytes', () =>
  withFile(`first\n${'x'.repeat(2 * 1024 * 1024)}\u0000`, async (directory) => {
    expect(await readFrom(directory, 1, 1)).toBe(
      'first\n\n[More lines exist. Use offset=2 to continue.]',
    )
  }))

test('bounds scanning past a long line when seeking to an offset', () =>
  withFile(`${'x'.repeat(9 * 1024 * 1024)}\nnext\n`, async (directory) => {
    await expect(readFrom(directory, 2)).rejects.toThrow(
      /8 MiB scan limit before completing line 2/,
    )
  }))
