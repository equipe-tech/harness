import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { CellId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Deferred, Effect, Layer, Schema, Stream } from 'effect'

import {
  assistantText,
  exec,
  hold,
  loopScenario,
  responseEnded,
  runWithLoop,
  scriptedProvider,
  stop,
  thread,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { DirectoryInstructions, instructionLoader } from './directory-instructions.ts'
import { followHistory } from './history-lineage.ts'
import { ProviderError } from './model-provider.ts'
import type { ModelCapability } from './model-provider.ts'
import { ThreadStore } from './thread-store.ts'
import { defineTool, ToolFailure, ToolWorkingDirectory } from './tool-registry.ts'

const wideModel: ModelCapability = {
  id: 'stub',
  name: 'Fixture',
  provider: 'Codex',
  thinkingLevels: ['low'],
  speeds: ['standard', 'fast'],
  imageInput: false,
  contextWindow: 1_000_000,
}

const note = (path: string, text: string, changed = false) =>
  [
    'Directory instructions for paths that tools touched. Each file applies to its directory and below and adds to the project instructions. It does not approve actions that already ran.',
    `## ${path}${changed ? ' (changed since it was loaded)' : ''}\n\n${text}`,
  ].join('\n\n')

const touchDeep = (id: string) => () =>
  Stream.make(
    exec(id, "await tools.look({ path: 'packages/deep/a/b/main.ts' })"),
    responseEnded('ToolUse'),
  )

let root = ''
let outside = ''

const scenario = async () => {
  root = await mkdtemp(join(tmpdir(), 'harness-instructions-'))

  outside = await mkdtemp(join(tmpdir(), 'harness-outside-'))

  await mkdir(join(root, 'packages', 'app', 'src'), { recursive: true })

  await writeFile(join(root, 'AGENTS.md'), 'Root rule\n')

  await writeFile(join(root, 'packages', 'app', 'AGENTS.md'), 'App rule\n')

  await writeFile(join(outside, 'AGENTS.md'), 'Outside rule\n')

  await mkdir(join(root, 'packages', 'large'), { recursive: true })

  await writeFile(join(root, 'packages', 'large', 'AGENTS.md'), `${'a'.repeat(32 * 1024)}tail`)

  await symlink(outside, join(root, 'linked'))

  await symlink(join(outside, 'AGENTS.md'), join(root, 'packages', 'app', 'src', 'AGENTS.md'))

  const look = defineTool({
    name: 'look',
    description: 'Look at a file.',
    outputSchema: Schema.Json,
    inputSchema: Schema.Struct({ path: Schema.String, rewrite: Schema.optionalKey(Schema.String) }),
    lockMode: 'shared',
    fileOperations: ({ path }) => [{ operation: 'Read', path }],
    run: ({ rewrite }) =>
      rewrite === undefined
        ? Effect.succeed('seen')
        : Effect.tryPromise({
            try: () => writeFile(join(root, 'packages', 'app', 'AGENTS.md'), rewrite),
            catch: () => new ToolFailure({ message: 'Could not rewrite' }),
          }).pipe(Effect.as('rewritten')),
  })

  const provider = scriptedProvider(
    [
      () =>
        Stream.make(
          exec(
            'first',
            "await tools.look({ path: 'packages/app/src/main.ts' }); await tools.look({ path: 'linked/file.ts' })",
          ),
          responseEnded('ToolUse'),
        ),
      () =>
        Stream.make(
          exec('second', "await tools.look({ path: 'packages/app/other.ts' })"),
          responseEnded('ToolUse'),
        ),
      () =>
        Stream.make(
          exec(
            'third',
            String.raw`await tools.look({ path: 'packages/app/src/main.ts', rewrite: 'New rule\n' })`,
          ),
          responseEnded('ToolUse'),
        ),
      stop,
    ],
    [wideModel],
  )

  const loaded = await runWithLoop(
    provider.layer,
    [look],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'Inspect the app', 'FollowUp')

      yield* loop.run(thread)

      return (yield* store.read(thread)).filter(
        (event): event is Extract<ThreadEvent, { _tag: 'InstructionsLoaded' }> =>
          event._tag === 'InstructionsLoaded',
      )
    }),
    undefined,
    ToolWorkingDirectory.layer(root),
    undefined,
    DirectoryInstructions.layer.pipe(Layer.provide(BunServices.layer)),
  )

  return { loaded, requests: provider.requests }
}

let observed: Awaited<ReturnType<typeof scenario>>

beforeAll(async () => {
  observed = await scenario()
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })

  await rm(outside, { recursive: true, force: true })
})

test('loads the instructions of a touched subdirectory once and again after a change', () => {
  expect(observed.loaded.map(({ files }) => files)).toEqual([
    [{ path: 'packages/app/AGENTS.md', text: 'App rule\n', changed: false }],
    [{ path: 'packages/app/AGENTS.md', text: 'New rule\n', changed: true }],
  ])
})

test('sends loaded instructions as a note after the tool results', () => {
  const [, second, third, fourth] = observed.requests

  expect(second?.messages.at(-1)).toEqual({
    _tag: 'RunNote',
    text: note('packages/app/AGENTS.md', 'App rule'),
  })

  expect(third?.messages.at(-1)?._tag).toBe('ToolResult')

  expect(fourth?.messages.at(-1)).toEqual({
    _tag: 'RunNote',
    text: note('packages/app/AGENTS.md', 'New rule', true),
  })
})

test('truncates an instruction file at 32 KiB and points to the full file', async () => {
  const found = await Effect.runPromise(
    Effect.flatMap(DirectoryInstructions, (instructions) =>
      instructions.find(root, ['packages/large/index.ts']),
    ).pipe(Effect.provide(DirectoryInstructions.layer), Effect.provide(BunServices.layer)),
  )

  expect(found).toEqual([
    {
      path: 'packages/large/AGENTS.md',
      text: `${'a'.repeat(32 * 1024)}\n\n[Truncated at 32 KiB. Read packages/large/AGENTS.md for the rest.]`,
    },
  ])
})

test('loads instructions for tool results that a resumed run sends after a restart', async () => {
  const database = join(root, 'resume.sqlite')
  const waiting = Deferred.makeUnsafe<void>()

  await mkdir(join(root, 'packages', 'resumed'), { recursive: true })

  await writeFile(join(root, 'packages', 'resumed', 'AGENTS.md'), 'Resumed rule\n')

  const look = defineTool({
    name: 'look',
    description: 'Look at a file.',
    outputSchema: Schema.Json,
    inputSchema: Schema.Struct({ path: Schema.String }),
    lockMode: 'shared',
    fileOperations: ({ path }) => [{ operation: 'Read', path }],
    run: () => Effect.succeed('seen'),
  })

  const before = scriptedProvider(
    [
      () =>
        Stream.make(
          exec('first', "await tools.look({ path: 'packages/resumed/main.ts' })"),
          responseEnded('ToolUse'),
        ),
      () => hold(waiting),
    ],
    [wideModel],
  )

  await Effect.runPromise(
    loopScenario(
      before.layer,
      [look],
      Effect.gen(function* () {
        const loop = yield* AgentLoop

        yield* loop.submit(thread, 'Inspect the app', 'FollowUp')

        yield* Effect.forkScoped(loop.run(thread))

        yield* Deferred.await(waiting)
      }),
      database,
      ToolWorkingDirectory.layer(root),
    ).pipe(Effect.timeout('30 seconds')),
  )

  const after = scriptedProvider([stop], [wideModel])

  await Effect.runPromise(
    loopScenario(
      after.layer,
      [look],
      Effect.flatMap(AgentLoop, (loop) => loop.run(thread)),
      database,
      ToolWorkingDirectory.layer(root),
      undefined,
      DirectoryInstructions.layer.pipe(Layer.provide(BunServices.layer)),
    ).pipe(Effect.timeout('30 seconds')),
  )

  expect(after.requests[0]?.messages.at(-1)).toEqual({
    _tag: 'RunNote',
    text: note('packages/resumed/AGENTS.md', 'Resumed rule'),
  })
})

test('sends the instructions again when an overflow compaction cuts their delivery', async () => {
  await mkdir(join(root, 'packages', 'compact'), { recursive: true })

  await writeFile(join(root, 'packages', 'compact', 'AGENTS.md'), 'Compact rule\n')

  const look = defineTool({
    name: 'look',
    description: 'Look at a file.',
    outputSchema: Schema.Json,
    inputSchema: Schema.Struct({ path: Schema.String }),
    lockMode: 'shared',
    fileOperations: ({ path }) => [{ operation: 'Read', path }],
    run: () => Effect.succeed('seen'),
  })

  const provider = scriptedProvider(
    [
      () =>
        Stream.make(
          exec('first', "await tools.look({ path: 'packages/compact/a.ts' })"),
          responseEnded('ToolUse'),
        ),
      () =>
        Stream.make(
          assistantText(`long answer ${'x'.repeat(4000)}`),
          exec('second', "await tools.look({ path: 'packages/compact/b.ts' })"),
          responseEnded('ToolUse'),
        ),
      () =>
        Stream.fail(new ProviderError({ reason: 'ContextOverflow', message: 'Fixture overflow.' })),
      stop,
    ],
    [wideModel],
  )

  const loaded = await runWithLoop(
    provider.layer,
    [look],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'Inspect the compact package', 'FollowUp')

      yield* loop.run(thread)

      return (yield* store.read(thread)).flatMap((event) =>
        event._tag === 'InstructionsLoaded' || event._tag === 'HistoryCompacted'
          ? [event._tag]
          : [],
      )
    }),
    undefined,
    ToolWorkingDirectory.layer(root),
    undefined,
    DirectoryInstructions.layer.pipe(Layer.provide(BunServices.layer)),
  )

  expect(loaded).toEqual(['InstructionsLoaded', 'HistoryCompacted', 'InstructionsLoaded'])

  expect(provider.requestAt(3).messages.slice(-2)).toEqual([
    expect.objectContaining({ _tag: 'ToolResult' }),
    { _tag: 'RunNote', text: note('packages/compact/AGENTS.md', 'Compact rule') },
  ])
})

test('sends instruction files beyond 64 KiB with the next request', async () => {
  const deep = join(root, 'packages', 'deep')

  await mkdir(join(deep, 'a', 'b'), { recursive: true })

  await Promise.all(
    [deep, join(deep, 'a'), join(deep, 'a', 'b')].map((directory) =>
      writeFile(join(directory, 'AGENTS.md'), 'r'.repeat(30_000)),
    ),
  )

  const look = defineTool({
    name: 'look',
    description: 'Look at a file.',
    outputSchema: Schema.Json,
    inputSchema: Schema.Struct({ path: Schema.String }),
    lockMode: 'shared',
    fileOperations: ({ path }) => [{ operation: 'Read', path }],
    run: () => Effect.succeed('seen'),
  })

  const provider = scriptedProvider([touchDeep('first'), touchDeep('second'), stop], [wideModel])

  const loaded = await runWithLoop(
    provider.layer,
    [look],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'Inspect the deep package', 'FollowUp')

      yield* loop.run(thread)

      return (yield* store.read(thread)).flatMap((event) =>
        event._tag === 'InstructionsLoaded' ? [event.files.map(({ path }) => path)] : [],
      )
    }),
    undefined,
    ToolWorkingDirectory.layer(root),
    undefined,
    DirectoryInstructions.layer.pipe(Layer.provide(BunServices.layer)),
  )

  expect(loaded).toEqual([
    ['packages/deep/AGENTS.md', 'packages/deep/a/AGENTS.md'],
    ['packages/deep/a/b/AGENTS.md'],
  ])
})

test('loads instructions when a file read starts before the cut and finishes at it', async () => {
  const runId = RunId.make('run')
  const toolCallId = ToolCallId.make('read')
  const cellId = CellId.make('cell')
  const file = 'packages/crossing/main.ts'

  await mkdir(join(root, 'packages', 'crossing'))

  await writeFile(join(root, 'packages', 'crossing', 'AGENTS.md'), 'Keep the ledger')

  const started: ThreadEvent = {
    _tag: 'ToolCallStarted',
    runId,
    toolCallId,
    sequence: 1,
    recordedAt: null,
    nested: { cellId, line: 1, name: 'read', arguments: { path: file } },
  }

  const other: ThreadEvent = {
    _tag: 'RunEnded',
    runId: RunId.make('other'),
    sequence: 2,
    recordedAt: null,
  }

  const finished: ThreadEvent = {
    _tag: 'ToolCallFinished',
    runId,
    toolCallId,
    sequence: 3,
    recordedAt: null,
    nested: { cellId, line: 1 },
    outcome: { _tag: 'Completed', content: 'ok' },
  }

  const cut: ThreadEvent = {
    _tag: 'HistoryCompacted',
    runId,
    sequence: 4,
    firstKept: 3,
    reason: 'Trigger',
    recordedAt: null,
    summary: 'summary',
    dropped: 0,
    excerpts: [],
  }

  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const directory = yield* ToolWorkingDirectory

      const load = yield* instructionLoader(store, directory, (call) =>
        call.nested && call.name === 'read' ? [{ operation: 'Read', path: file }] : [],
      )

      for (const events of [
        [started, other, finished, cut],
        [started, finished, other, cut],
      ]) {
        followHistory(undefined, events)

        expect(yield* load(thread, runId, events)).toMatchObject([
          {
            _tag: 'InstructionsLoaded',
            files: [
              { path: 'packages/crossing/AGENTS.md', text: 'Keep the ledger', changed: false },
            ],
          },
        ])
      }
    }).pipe(
      Effect.provide([
        ThreadStore.sqlite(join(root, 'crossing.sqlite')),
        ToolWorkingDirectory.layer(root),
        DirectoryInstructions.layer.pipe(Layer.provide(BunServices.layer)),
      ]),
    ),
  )
})
