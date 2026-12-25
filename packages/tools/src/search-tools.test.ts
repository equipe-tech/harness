import { afterAll, beforeAll, expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { BunServices } from '@effect/platform-bun'
import type { Tool } from '@harness/agent-loop/tool-registry'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, FileSystem } from 'effect'
import type { Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { ChildProcessHandle } from 'effect/process/ChildProcessSpawner'

import { makeFileSearch } from './files.ts'
import { makeSearchTools } from './search-tools.ts'

let directory: string
let workingDirectory: string
let tools: ReadonlyArray<Tool>

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'harness-search-'))

  workingDirectory = join(directory, 'worktree')

  await Promise.all([
    mkdir(join(workingDirectory, '.git'), { recursive: true }),
    mkdir(join(workingDirectory, 'src', 'service'), { recursive: true }),
    mkdir(join(workingDirectory, 'src', 'z-library'), { recursive: true }),
    mkdir(join(workingDirectory, 'ties', 'a', 'deep'), { recursive: true }),
    mkdir(join(workingDirectory, 'ties', 'z'), { recursive: true }),
    mkdir(join(workingDirectory, 'wide'), { recursive: true }),
    ...['z-last', 'b-second', 'a-first'].map((path) =>
      mkdir(join(workingDirectory, 'ordered', path), { recursive: true }),
    ),
  ])

  await Promise.all([
    writeFile(join(workingDirectory, '.gitignore'), 'ignored.txt\n'),
    symlink(join(workingDirectory, '.git'), join(workingDirectory, 'metadata-link'), 'junction'),
    writeFile(join(workingDirectory, 'ignored.txt'), 'unlisted token\n'),
    writeFile(join(workingDirectory, '.git', 'metadata.txt'), 'unlisted token\n'),
    writeFile(join(workingDirectory, '.index.txt'), 'unlisted token\n'),
    writeFile(
      join(workingDirectory, 'src', 'service', 'handler.ts'),
      'title\nparse[1]\ntail\nparse[2]\nagain parse[3]\n',
    ),
    writeFile(join(workingDirectory, 'src', 'service', 'helper.ts'), 'side effect\n'),
    writeFile(join(workingDirectory, 'src', 'template.ts'), 'template\n'),
    writeFile(join(workingDirectory, 'src', 'shell.sh'), 'PARSE[2]\n'),
    writeFile(join(workingDirectory, 'src', 'z-library', 'hbdnler.ts'), 'alternate\n'),
    writeFile(join(workingDirectory, 'legacy-handler.ts'), 'deprecated\n'),
    writeFile(join(workingDirectory, 'src', 'unrelated.ts'), 'highlight '.repeat(150)),
    writeFile(join(directory, 'external.txt'), 'External definition\n'),
    writeFile(join(directory, 'corrupt-rg'), 'abd'),
    writeFile(
      join(workingDirectory, 'wide', 'byte-search.data'),
      `${'日'.repeat(500)}\n`.repeat(40),
    ),
    writeFile(
      join(workingDirectory, 'wide', 'context-search.data'),
      `${'日'.repeat(500)}\n`.repeat(20) +
        'needle one\n' +
        `${'日'.repeat(500)}\n`.repeat(40) +
        'needle two\n' +
        `${'日'.repeat(500)}\n`.repeat(20),
    ),
    ...['z-last', 'b-second', 'a-first'].map((path) =>
      writeFile(join(workingDirectory, 'ordered', path, 'match.log'), 'stable\nstable\n'),
    ),
    writeFile(join(workingDirectory, 'ties', 'a', 'deep', 'shared.ts'), ''),
    writeFile(join(workingDirectory, 'ties', 'z', 'shared.ts'), ''),
    ...Array.from({ length: 300 }, (_, index) =>
      writeFile(
        join(workingDirectory, 'wide', `${'x'.repeat(195)}${String(index).padStart(3, '0')}.log`),
        '',
      ),
    ),
  ])

  if (process.platform !== 'win32') {
    await mkdir(join(workingDirectory, 'literal', 'dir'), { recursive: true })

    await Promise.all([
      promisify(execFile)('mkfifo', [join(workingDirectory, 'blocked')]),
      writeFile(join(workingDirectory, 'literal', String.raw`dir\name.ts`), ''),
      writeFile(join(workingDirectory, 'literal', 'dir', 'name.ts'), ''),
    ])
  }

  tools = await Effect.runPromise(makeSearchTools.pipe(Effect.provide(BunServices.layer)))
})

afterAll(() => rm(directory, { recursive: true, force: true }))

const invoke = (registered: ReadonlyArray<Tool>, name: string, args: Schema.Json) => {
  const tool = registered.find(({ definition }) => definition.name === name)

  if (tool === undefined) {
    return Effect.die(new Error(`Missing tool ${name}`))
  }

  return tool.prepare(args).pipe(
    Effect.flatMap((execute) =>
      execute.run({
        workingDirectory,
        threadId: ThreadId.make('search-thread'),
        runId: RunId.make('search-run'),
        toolCallId: ToolCallId.make(name),
      }),
    ),
  )
}

const run = (name: string, args: Schema.Json) => Effect.runPromise(invoke(tools, name, args))

test('search respects ignore rules and finds hidden files outside .git', async () => {
  expect(await run('search', { pattern: 'unlisted token' })).toBe('.index.txt:1: unlisted token')
})

test('search picks the same first matches in path and line order across files', async () => {
  const args = { pattern: 'stable', path: 'ordered', limit: 3 }

  const expected =
    'ordered/a-first/match.log:1: stable\nordered/a-first/match.log:2: stable\nordered/b-second/match.log:1: stable\n[3 more matching lines. Narrow pattern, path, or glob.]'

  expect(await run('search', args)).toBe(expected)

  expect(await run('search', args)).toBe(expected)
})

test('search counts matches omitted by its own UTF-8 byte cap', async () => {
  const output = String(
    await run('search', { pattern: '^日', path: 'wide/byte-search.data', limit: 100 }),
  )

  const rows = output.split('\n')

  expect(rows).toHaveLength(34)
  expect(rows.at(-2)).toBe(`wide/byte-search.data:33: ${'日'.repeat(500)}`)
  expect(rows.at(-1)).toBe('[7 more matching lines. Narrow pattern, path, or glob.]')
  expect(Buffer.byteLength(output)).toBeLessThanOrEqual(50 * 1024)
})

test('search drops context before any match when its byte budget fills', async () => {
  const output = String(
    await run('search', { pattern: 'needle', path: 'wide/context-search.data', context: 20 }),
  )

  const rows = output.split('\n')

  expect(rows.filter((row) => row.includes(': needle'))).toEqual([
    'wide/context-search.data:21: needle one',
    'wide/context-search.data:62: needle two',
  ])

  expect(rows.at(-1)).toBe('[Context truncated. Reduce context or narrow the search.]')
  expect(rows.some((row) => row.includes('more matching'))).toBe(false)
  expect(Buffer.byteLength(output)).toBeLessThanOrEqual(50 * 1024)
})

test('search treats a literal pattern as text and filters by glob', async () => {
  expect(
    await run('search', {
      pattern: 'PARSE[2]',
      glob: 'src/**/*.ts',
      ignoreCase: true,
      literal: true,
    }),
  ).toBe('src/service/handler.ts:4: parse[2]')
})

test('search marks a shortened line', async () => {
  expect(await run('search', { pattern: '^highlight' })).toBe(
    `src/unrelated.ts:1: ${'highlight '.repeat(50)} [line truncated]`,
  )
})

test('search distinguishes no matches from an invalid regex', async () => {
  expect(await run('search', { pattern: 'missing symbol' })).toBe('No matches found.')

  await expect(run('search', { pattern: '(' })).rejects.toMatchObject({
    _tag: 'ToolFailure',
    message: expect.stringContaining('unclosed group'),
  })
})

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'search and files keep their results and report the paths they could not read',
  async () => {
    const path = join(directory, 'partly-readable')
    const locked = join(path, 'data')

    await mkdir(locked, { recursive: true })

    await writeFile(join(path, 'helper.ts'), 'side effect\n')

    await chmod(locked, 0o000)

    try {
      const searchNote =
        '[Incomplete results. Could not read some paths, for example ./data: IO error for operation on ./data: Permission denied (os error 13)]'

      expect(await run('search', { pattern: 'side effect', path })).toBe(
        `../partly-readable/helper.ts:1: side effect\n${searchNote}`,
      )

      expect(await run('search', { pattern: 'missing symbol', path })).toBe(
        `No matches found.\n${searchNote}`,
      )

      expect(await run('files', { query: 'helper.ts', path })).toBe(
        '../partly-readable/helper.ts\n[Incomplete results. Could not read some paths, for example ./data: Permission denied (os error 13)]',
      )

      const suggested = await Effect.runPromise(
        makeFileSearch.pipe(
          Effect.flatMap((search) => search(path, 'helper', 10)),
          Effect.provide(BunServices.layer),
        ),
      )

      expect(suggested).toEqual(['helper.ts'])
    } finally {
      await chmod(locked, 0o700)
    }
  },
)

test('files reports an invalid glob', async () => {
  await expect(run('files', { glob: '[' })).rejects.toMatchObject({
    _tag: 'ToolFailure',
    message: expect.stringContaining('unclosed character class'),
  })
})

test('search and files accept an absolute target outside the working directory', async () => {
  const path = join(directory, 'external.txt')

  expect(await run('search', { pattern: 'External', path })).toBe(
    '../external.txt:1: External definition',
  )

  expect(await run('files', { query: 'external.txt', path })).toBe('../external.txt')
})

test('search and files reject a root that resolves to .git', async () => {
  const failure = { _tag: 'ToolFailure', message: expect.stringContaining('.git metadata') }

  await expect(
    run('search', { pattern: 'unlisted token', path: 'metadata-link' }),
  ).rejects.toMatchObject(failure)

  await expect(run('files', { glob: '*', path: 'metadata-link' })).rejects.toMatchObject(failure)
})

test('files lets ripgrep resolve a glob under the scoped directory', async () => {
  expect(await run('files', { glob: './service/**', path: 'src', limit: 1 })).toBe(
    'src/service/handler.ts\n[1 more file. Narrow query, path, or glob.]',
  )
})

test('files lists the shallowest files when it gets neither query nor glob', async () => {
  expect(await run('files', { path: 'ties' })).toBe('ties/z/shared.ts\nties/a/deep/shared.ts')
})

test('files applies a query to the files that a glob selects', async () => {
  expect(await run('files', { query: 'handler.ts', glob: 'src/**' })).toBe(
    'src/service/handler.ts\nsrc/z-library/hbdnler.ts',
  )
})

test('files rejects a query that normalizes to empty', async () => {
  await expect(run('files', { query: '././', path: 'does-not-exist' })).rejects.toMatchObject({
    _tag: 'ToolFailure',
    message: expect.stringContaining('Query is empty'),
  })
})

test.skipIf(process.platform === 'win32')(
  'files preserves literal backslashes in Unix names',
  async () => {
    expect(await run('files', { query: 'dir\\name.ts', path: 'literal' })).toBe(
      String.raw`literal/dir\name.ts`,
    )
  },
)

test('files caps its own output by bytes and counts every omitted path', async () => {
  const output = String(await run('files', { glob: '*.log', path: 'wide', limit: 500 }))

  const rows = output.split('\n')

  expect(rows).toHaveLength(246)
  expect(rows.at(-2)).toBe(`wide/${'x'.repeat(195)}244.log`)
  expect(rows.at(-1)).toBe('[55 more files. Narrow query, path, or glob.]')
  expect(Buffer.byteLength(output)).toBeLessThanOrEqual(50 * 1024)
})

test('search rejects a changed bundled binary after an earlier successful launch', async () => {
  const registered = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      let binaryChanged = false

      const tools = yield* makeSearchTools.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFile: (path) => fs.readFile(binaryChanged ? join(directory, 'corrupt-rg') : path),
        }),
      )

      const first = yield* invoke(tools, 'files', {
        query: 'external.txt',
        path: join(directory, 'external.txt'),
      })

      binaryChanged = true

      return { first, tools }
    }).pipe(Effect.provide(BunServices.layer)),
  )

  expect(registered.first).toBe('../external.txt')

  await expect(
    Effect.runPromise(invoke(registered.tools, 'search', { pattern: 'unlisted token' })),
  ).rejects.toMatchObject({
    _tag: 'ToolFailure',
    message: expect.stringContaining('checksum mismatch'),
  })
})

test.skipIf(process.platform === 'win32')(
  'search and files reject a FIFO before spawning',
  async () => {
    const failure = {
      _tag: 'ToolFailure',
      message: expect.stringContaining('regular file or directory'),
    }

    const registered = await Effect.runPromise(
      makeSearchTools.pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.die(new Error('Started a subprocess for the FIFO')),
          ),
        ),
        Effect.provide(BunServices.layer),
      ),
    )

    await expect(
      Effect.runPromise(invoke(registered, 'search', { pattern: 'needle', path: 'blocked' })),
    ).rejects.toMatchObject(failure)

    await expect(
      Effect.runPromise(invoke(registered, 'files', { glob: '*', path: 'blocked' })),
    ).rejects.toMatchObject(failure)
  },
)

test.skipIf(process.platform === 'win32')(
  'interrupting a blocked search reaps the ripgrep process',
  async () => {
    const { running, child } = await Effect.runPromise(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const started = yield* Deferred.make<ChildProcessHandle>()

        const observing = ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) {
            return Effect.die(new Error('Expected a ripgrep command'))
          }

          const blocked = ChildProcess.make(
            command.command,
            ['--json', 'needle', '--', join(workingDirectory, 'blocked')],
            command.options,
          )

          return spawner
            .spawn(blocked)
            .pipe(Effect.tap((handle) => Deferred.succeed(started, handle)))
        })

        const registered = yield* makeSearchTools.pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observing),
        )

        const fiber = yield* invoke(registered, 'search', {
          pattern: 'needle',
          path: 'src',
        }).pipe(Effect.forkScoped)

        const child = yield* Deferred.await(started)

        const running = yield* child.isRunning

        yield* Fiber.interrupt(fiber)

        return { running, child }
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    )

    try {
      expect(running).toBe(true)
      expect(() => process.kill(child.pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    } finally {
      if (await Effect.runPromise(child.isRunning)) {
        await Effect.runPromise(child.kill({ killSignal: 'SIGKILL' }))
      }
    }
  },
)

test('searching a parent removes the path back into the working directory', async () => {
  const scope = { path: '..', glob: 'worktree/src/service/handler.ts' }

  expect(await run('files', scope)).toBe('src/service/handler.ts')

  expect(await run('search', { ...scope, pattern: 'parse\\[1\\]' })).toBe(
    'src/service/handler.ts:2: parse[1]',
  )
})

test('directory aliases keep their selected name in the result', async () => {
  await symlink(
    join(workingDirectory, 'src', 'service'),
    join(workingDirectory, 'service-link'),
    'junction',
  )

  expect(await run('files', { path: 'service-link', query: 'handler' })).toBe(
    'service-link/handler.ts',
  )
})
