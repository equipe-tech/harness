import { expect, test } from 'bun:test'

import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Stream } from 'effect'

import { makeSearch } from './search.ts'

const query = (
  chunks: ReadonlyArray<string>,
  display: (path: string) => string = (path) => path,
) => {
  const search = makeSearch({
    resolveTarget: () => Effect.succeed({ path: '.', cwd: '/project', display }),
    run: (_target, _flags, consume) =>
      Effect.map(consume(Stream.fromArray(chunks)), (output) => ({ ...output, notes: [] })),
  })

  return Effect.runPromise(
    search.prepare({ pattern: 'match', limit: 1, context: 1 }).pipe(
      Effect.flatMap((prepared) =>
        prepared.run({
          workingDirectory: '/project',
          threadId: ThreadId.make('thread'),
          runId: RunId.make('run'),
          toolCallId: ToolCallId.make('call'),
        }),
      ),
    ),
  )
}

const line = (type: 'context' | 'match', number: number, text: string, name: string) =>
  JSON.stringify({
    type,
    data: {
      path: { text: name },
      lines: { bytes: Buffer.from(`${text}\r\n`).toString('base64') },
      line_number: number,
    },
  })

const first = line('match', 2, 'match 🎵', 'música.ts')

test('counts hidden matches without rendering their paths and preserves context across chunks', async () => {
  const seen = new Set<string>()

  const rest = Array.from({ length: 512 }, (_, index) =>
    line('match', 1, 'match', `other-${index}.ts`),
  )

  const chunks = [
    `{"type":"begin"}\n${line('context', 1, 'before', 'música.ts')}\n${first.slice(0, 18)}`,
    `${first.slice(18)}\r`,
    `\n${line('context', 3, 'after', 'música.ts')}\n`,
    rest.join('\n'),
    '\n{"type":"end"}\n{"type":"summary"}',
  ]

  const output = await query(chunks, (path) => {
    seen.add(path)

    return path
  })

  expect(output).toBe(
    'música.ts-1- before\nmúsica.ts:2: match 🎵\nmúsica.ts-3- after\n[512 more matching lines. Narrow pattern, path, or glob.]',
  )

  expect([...seen]).toEqual(['música.ts'])
})

test('a complete preview still rejects incomplete, malformed or unexpected later records', async () => {
  for (const invalid of [
    '{',
    '{broken}',
    '{"type":"match"}',
    '{"type":"unknown"}',
    '',
    '{\n"type":"end"}',
  ]) {
    await expect(query([first, '\n', invalid, '\n{"type":"summary"}\n'])).rejects.toMatchObject({
      _tag: 'ToolFailure',
      message: 'Could not decode ripgrep search output.',
    })
  }
})
