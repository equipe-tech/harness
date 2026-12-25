import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, FileSystem } from 'effect'

import { ToolOutputSpill } from './tool-output.ts'

test('projects the same oversized result to one complete file after a restart', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.makeTempDirectoryScoped()
    const database = join(root, 'threads.sqlite')
    const content = 'begin' + 'x'.repeat(60_000) + 'end'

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

    const [directory = ''] = (yield* fs.readDirectory(root)).filter(
      (name) => name !== 'threads.sqlite',
    )

    const [name = ''] = yield* fs.readDirectory(join(root, directory))
    const path = join(yield* fs.realPath(root), directory, name)

    expect(first).toEqual({
      _tag: 'Completed',
      content: expect.stringMatching(/^beginx+…x+end\n\[Output truncated\. Full output: /),
    })

    yield* fs.writeFileString(path, 'begin')

    expect(yield* project).toEqual(first)
    expect(yield* fs.readFileString(path)).toBe(content)
    expect(yield* fs.readDirectory(join(root, directory))).toEqual([name])
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))
