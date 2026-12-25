import { expect, test } from 'bun:test'

import type { Tool } from '@harness/agent-loop/tool-registry'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Stream } from 'effect'
import type { Schema } from 'effect'

import { makeFiles } from './files.ts'
import type { Ripgrep } from './ripgrep.ts'
import { makeSearch } from './search.ts'

const scan = (
  chunks: ReadonlyArray<string>,
  display: (path: string) => string = (path) => path,
  notes: ReadonlyArray<string> = [],
): Ripgrep => ({
  resolveTarget: () => Effect.succeed({ path: '.', cwd: '/project', display }),
  run: (_target, _flags, consume) =>
    Effect.map(consume(Stream.fromArray(chunks)), (output) => ({ ...output, notes })),
})

const runTool = (tool: Tool, input: Schema.Json) =>
  Effect.runPromise(
    tool.prepare(input).pipe(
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

const query = (chunks: ReadonlyArray<string>, display?: (path: string) => string) =>
  runTool(makeSearch(scan(chunks, display)), { pattern: 'match', limit: 1, context: 1 })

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

const wideNote = `[Incomplete results: ${'é'.repeat(500)}]`

test('a full search preview gives up a match to leave room for a warning', async () => {
  const matches = Array.from({ length: 34 }, (_, index) =>
    line('match', index + 1, '語'.repeat(index === 33 ? 178 : 500), 'f.txt'),
  )

  const search = (notes: ReadonlyArray<string>) =>
    runTool(makeSearch(scan([matches.join('\n')], undefined, notes)), { pattern: 'match' })

  expect(String(await search([])).split('\n')).toHaveLength(34)

  const output = String(await search([wideNote]))

  expect(output.split('\n').slice(33)).toEqual([
    '[1 more matching line. Narrow pattern, path, or glob.]',
    wideNote,
  ])

  expect(Buffer.byteLength(output)).toBeLessThanOrEqual(50 * 1024)
})

test('a full file listing leaves room for a warning', async () => {
  const names = Array.from({ length: 1000 }, (_, index) => `${index}`.padStart(60, '0'))

  const output = String(
    await runTool(makeFiles(scan([`${names.join('\0')}\0`], undefined, [wideNote])), {
      limit: 1000,
    }),
  )

  expect(output.split('\n').slice(-2)).toEqual([
    expect.stringMatching(/^\[\d+ more files\./u),
    wideNote,
  ])

  expect(Buffer.byteLength(output)).toBeLessThanOrEqual(50 * 1024)
})
