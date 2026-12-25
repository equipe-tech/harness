import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, FileSystem, Option } from 'effect'

import { ToolOutputSpill } from './tool-output.ts'

const content = 'begin' + 'x'.repeat(60_000) + 'end'

const savedOnce = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped()
  const database = join(root, 'threads.sqlite')

  yield* fs.writeFile(database, new Uint8Array())

  const project = ToolOutputSpill.pipe(
    Effect.flatMap((spill) =>
      spill.project(
        { _tag: 'Completed', content },
        {
          threadId: ThreadId.make('thread'),
          runId: RunId.make('run'),
          toolCallId: ToolCallId.make('call'),
        },
      ),
    ),
    Effect.provide(ToolOutputSpill.forDatabase(database)),
  )

  const first = yield* project

  const [name = ''] = (yield* fs.readDirectory(root)).filter((entry) => entry !== 'threads.sqlite')

  const directory = join(yield* fs.realPath(root), name)
  const [file = ''] = yield* fs.readDirectory(directory)

  return { fs, project, first, directory, file, path: join(directory, file) }
})

test('projects the same oversized result to one complete file after a restart', () =>
  Effect.gen(function* () {
    const { fs, project, first, directory, file, path } = yield* savedOnce

    expect(first).toEqual({
      _tag: 'Completed',
      content: expect.stringMatching(/^beginx+…x+end\n\[Output truncated\. Full output: /),
    })

    yield* fs.writeFileString(path, 'begin')

    const reader = yield* fs.open(path)

    expect(yield* project).toEqual(first)
    expect(yield* fs.readFileString(path)).toBe(content)
    expect(yield* fs.readDirectory(directory)).toEqual([file])

    const held = Option.getOrThrow(yield* reader.readAlloc(64))

    expect(new TextDecoder().decode(held)).toBe('begin')
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('leaves no temporary file when the output cannot replace the saved one', () =>
  Effect.gen(function* () {
    const { fs, project, directory, file, path } = yield* savedOnce

    yield* fs.remove(path)

    yield* fs.makeDirectory(path)

    expect(yield* project).toEqual({
      _tag: 'Completed',
      content: expect.stringMatching(/\[Output truncated\. Could not save the full output\.\]$/),
    })

    expect(yield* fs.readDirectory(directory)).toEqual([file])
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))
