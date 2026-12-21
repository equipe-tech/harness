import { expect, test } from 'bun:test'
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'

import { read, readTextStream } from './read.ts'

const readFrom = (workingDirectory: string, offset = 1, limit?: number, path = 'fixture.txt') =>
  Effect.runPromise(
    read.prepare(limit === undefined ? { path, offset } : { path, offset, limit }).pipe(
      Effect.flatMap((invoke) =>
        invoke.run({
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

test('resumes at the numbered UTF-8 line trimmed across scan blocks to fit the notice', async () => {
  const skipped = 'x'.repeat(256 * 1024 - Buffer.byteLength('\n📘\n') - 1)
  const omitted = 'é'.repeat(25_594)
  const page = `${skipped}\n📘\n${omitted}\n`

  const readPage = (offset: number, tail = '') =>
    readTextStream(
      new Blob([page, tail]).stream(),
      { path: 'page.txt', offset, limit: 2, lineNumbers: true },
      new AbortController().signal,
    )

  expect(await readPage(2)).toBe(`2: 📘\n3: ${omitted}\n`)

  expect(await readPage(2, 'end')).toBe('2: 📘\n\n[More lines exist. Use offset=3 to continue.]')

  expect(await readPage(3, 'end')).toBe(`3: ${omitted}\n4: end`)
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

test('follows a directory symlink before applying a parent component', () =>
  withFile('lexical\n', async (directory) => {
    await mkdir(join(directory, 'nested/deep'), { recursive: true })

    await writeFile(join(directory, 'nested/fixture.txt'), 'physical\n')

    await symlink('nested/deep', join(directory, 'alias'))

    expect(await readFrom(directory, 1, undefined, 'alias/../fixture.txt')).toBe('physical\n')

    await expect(readFrom(directory, 1, undefined, 'fixture.txt/')).rejects.toThrow()
  }))

test('only returns the last byte at the scan cap when it is the end of the file', () =>
  withFile(`${'x'.repeat(8 * 1024 * 1024 - 2)}\nx`, async (directory) => {
    expect(await readFrom(directory, 2)).toBe('x')

    await appendFile(join(directory, 'fixture.txt'), 'y')

    await expect(readFrom(directory, 2)).rejects.toThrow(
      /8 MiB scan limit before completing line 2/,
    )
  }))

test('does not advertise the start of a line it cannot finish within the scan limit', () =>
  withFile(`first\n${'x'.repeat(8 * 1024 * 1024)}`, async (directory) => {
    expect(await readFrom(directory)).toBe(
      'first\n\n[8 MiB scan limit reached. No further line offset is available.]',
    )
  }))

test('bounds scanning past a long line when seeking to an offset', () =>
  withFile(`${'x'.repeat(9 * 1024 * 1024)}\nnext\n`, async (directory) => {
    await expect(readFrom(directory, 2)).rejects.toThrow(
      /8 MiB scan limit before completing line 2/,
    )
  }))

test('interrupts a long seek even when the file bytes are already available', async () => {
  const controller = new AbortController()
  const reason = new Error('cancel seek')
  const cancellations: Array<unknown> = []

  const chunks = new ReadableStream<Uint8Array>({
    start(stream) {
      stream.enqueue(new Uint8Array(1024 * 1024).fill(10))
    },
    cancel(cause) {
      cancellations.push(cause)
    },
  })

  const result = readTextStream(
    chunks,
    { path: 'long.log', offset: 900_000, limit: 1 },
    controller.signal,
  )

  const interrupt = setImmediate(() => controller.abort(reason))

  try {
    await expect(result).rejects.toBe(reason)

    expect(cancellations).toEqual([reason])
  } finally {
    clearImmediate(interrupt)
  }
})

test('keeps the first selected character across blocks and ignores binary bytes outside the page', async () => {
  const chunks = new ReadableStream<Uint8Array>({
    start(stream) {
      const text = Buffer.from('📘\r\n\uFEFF\r\n\0')

      stream.enqueue(Buffer.concat([Uint8Array.of(255, 10, 10), text.subarray(0, 2)]))

      stream.enqueue(text.subarray(2))

      stream.close()
    },
  })

  expect(
    await readTextStream(
      chunks,
      { path: 'partial.log', offset: 3, lineNumbers: true, limit: 2 },
      new AbortController().signal,
    ),
  ).toBe('3: 📘\r\n4: \uFEFF\r\n\n[More lines exist. Use offset=5 to continue.]')
})

test('cancels the file stream when the signal aborts during a pending read', async () => {
  const pulled = Promise.withResolvers<void>()
  const stopped = new Error('stopped')
  const controller = new AbortController()
  const cancellations: Array<unknown> = []

  const chunks = new ReadableStream<Uint8Array>({
    pull: () => {
      pulled.resolve()

      return Promise.withResolvers<void>().promise
    },
    cancel: (reason) => {
      cancellations.push(reason)
    },
  })

  const result = readTextStream(chunks, { path: 'pending.txt' }, controller.signal)

  await pulled.promise

  controller.abort(stopped)

  expect(cancellations).toEqual([stopped])

  await expect(result).rejects.toBe(stopped)
})

test('declares the normal form of the path that it reads', () => {
  expect(read.fileOperations({ path: './docs/../notes.txt' })).toEqual([
    { operation: 'Read', path: 'notes.txt' },
  ])
})
