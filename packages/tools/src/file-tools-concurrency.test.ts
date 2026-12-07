import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider, ModelSettings } from '@harness/agent-loop/model-provider'
import type { ModelRequest, ProviderEvent } from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { defineTool, ToolRegistry, ToolWorkingDirectory } from '@harness/agent-loop/tool-registry'
import type { Tool } from '@harness/agent-loop/tool-registry'
import { ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Layer, Schema, Stream } from 'effect'

import { makeApplyPatch } from './apply-patch.ts'
import { FileMutationLocks } from './file-mutation-locks.ts'
import { read } from './read.ts'

const signal = (gate: Deferred.Deferred<void>) => Deferred.succeed(gate, undefined)

const cell = (id: string, lines: ReadonlyArray<string>): ProviderEvent => ({
  _tag: 'ItemClosed',
  item: {
    _tag: 'ToolCall',
    name: 'exec',
    toolCallId: ToolCallId.make(id),
    arguments: { code: lines.join('\n') },
  },
})

const patch = (old: string, replacement: string) =>
  `tools.apply_patch(${JSON.stringify(`*** Begin Patch\n*** Update File: fixture.txt\n@@\n-${old}\n+${replacement}\n*** End Patch`)})`

const end = (stopReason: 'ToolUse' | 'Stop'): ProviderEvent => ({
  _tag: 'ResponseEnded',
  stopReason,
  unfinished: false,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
})

const loopLayer = (
  cwd: string,
  locks: Layer.Layer<FileMutationLocks>,
  script: (request: ModelRequest) => Stream.Stream<ProviderEvent>,
  tools: ReadonlyArray<Tool> = [],
) =>
  AgentLoop.layer.pipe(
    Layer.provide(QuotaLedger.discard),
    Layer.provideMerge([
      Layer.succeed(ModelProvider, {
        models: [],
        stream: (request) =>
          request.messages.some((message) => message._tag === 'ToolResult')
            ? Stream.make(end('Stop'))
            : script(request),
      }),
      Layer.succeed(ModelSettings, {
        model: 'fixture',
        thinking: 'off',
        speed: 'standard',
        systemPrompt: 'Work on fixture.txt.',
      }),
      Layer.effect(
        ToolRegistry,
        makeApplyPatch.pipe(
          Effect.map((applyPatch) => ToolRegistry.make([read, applyPatch, ...tools])),
        ),
      ).pipe(Layer.provide(locks)),
      ThreadStore.sqlite(':memory:'),
      ToolWorkingDirectory.layer(cwd),
      ToolOutputSpill.layer().pipe(Layer.provide(BunServices.layer)),
    ]),
  )

const watchLocks = (
  wrap: (underlying: typeof FileMutationLocks.Service) => typeof FileMutationLocks.Service,
) =>
  Layer.effect(FileMutationLocks, FileMutationLocks.pipe(Effect.map(wrap))).pipe(
    Layer.provide(FileMutationLocks.layer),
  )

const withFixture = async (run: (directory: string) => Promise<void>) => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-file-locks-'))

  try {
    await writeFile(join(directory, 'fixture.txt'), 'old\n')

    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const patchAndRead = () =>
  Stream.make(
    cell('patch-and-read', [
      `const patched = ${patch('old', 'new')};`,
      'await tools.entered({});',
      'const reading = tools.read({ path: "fixture.txt" });',
      'text(await tools.release({}));',
      'text(await patched);',
      'text(await reading);',
    ]),
    end('ToolUse'),
  )

test('keeps read out of a live apply_patch while a no-lock tool can run', () =>
  withFixture(async (cwd) => {
    const entered = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()

    const locks = watchLocks((underlying) => ({
      withPaths: (paths, work) =>
        underlying.withPaths(
          paths,
          signal(entered).pipe(Effect.andThen(Deferred.await(release)), Effect.andThen(work)),
        ),
    }))

    const barrier = defineTool({
      name: 'release',
      description: 'Let the patch proceed.',
      inputSchema: Schema.Record(Schema.String, Schema.Json),
      lockMode: 'none',
      run: () => signal(release).pipe(Effect.as('released')),
    })

    const patchEntered = defineTool({
      name: 'entered',
      description: 'Wait until the patch holds its file lock.',
      inputSchema: Schema.Record(Schema.String, Schema.Json),
      lockMode: 'none',
      run: () => Deferred.await(entered).pipe(Effect.as('entered')),
    })

    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const thread = ThreadId.make('same-run')
        const loop = yield* AgentLoop
        const store = yield* ThreadStore

        yield* loop.submit(thread, 'Patch and read.', 'Interrupt')

        yield* loop.run(thread)

        return yield* store.read(thread)
      }).pipe(
        Effect.provide(loopLayer(cwd, locks, patchAndRead, [barrier, patchEntered])),
        Effect.timeout('30 seconds'),
      ),
    )

    const names = new Map(
      events.flatMap((event) =>
        event._tag === 'ToolCallStarted' && event.nested
          ? [[event.toolCallId, event.nested.name] as const]
          : [],
      ),
    )

    expect(Array.from(names.values())).toEqual(['apply_patch', 'entered', 'read', 'release'])

    const finished = events.flatMap((event) =>
      event._tag === 'ToolCallFinished' && event.nested
        ? [[names.get(event.toolCallId), event.outcome] as const]
        : [],
    )

    expect(Object.fromEntries(finished)).toEqual({
      entered: { _tag: 'Completed', content: 'entered' },
      release: { _tag: 'Completed', content: 'released' },
      apply_patch: {
        _tag: 'Completed',
        content: 'Success. Updated the following files:\nM fixture.txt\n',
      },
      read: { _tag: 'Completed', content: 'new\n' },
    })

    expect(
      finished.flatMap(([name]) => (name === 'apply_patch' || name === 'read' ? [name] : [])),
    ).toEqual(['apply_patch', 'read'])
  }))

test('serializes apply_patch calls to the same file across two threads', () =>
  withFixture(async (cwd) => {
    const firstEntered = Deferred.makeUnsafe<void>()
    const secondRequested = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()
    const order: Array<string> = []
    let requests = 0

    const locks = watchLocks((underlying) => ({
      withPaths: (paths, work) =>
        Effect.suspend(() => {
          requests += 1

          if (requests === 1) {
            return underlying.withPaths(
              paths,
              signal(firstEntered).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(work),
                Effect.tap(() =>
                  Effect.sync(() => {
                    order.push('first written')
                  }),
                ),
              ),
            )
          }

          return signal(secondRequested).pipe(
            Effect.andThen(
              underlying.withPaths(
                paths,
                Effect.sync(() => {
                  order.push('second started')
                }).pipe(Effect.andThen(work)),
              ),
            ),
          )
        }),
    }))

    const first = ThreadId.make('first')
    const second = ThreadId.make('second')

    const script = ({ threadId }: ModelRequest) =>
      Stream.make(
        cell(threadId, [
          `text(await ${threadId === first ? patch('old', 'middle') : patch('middle', 'final')})`,
        ]),
        end('ToolUse'),
      )

    const events = await Effect.runPromise(
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore

        yield* loop.submit(first, 'Write middle.', 'Interrupt')

        yield* loop.submit(second, 'Write final.', 'Interrupt')

        const left = yield* loop.run(first).pipe(Effect.forkScoped)

        yield* Deferred.await(firstEntered)

        const right = yield* loop.run(second).pipe(Effect.forkScoped)

        yield* Deferred.await(secondRequested)

        yield* signal(release)

        yield* Fiber.joinAll([left, right])

        return yield* store.read(second)
      }).pipe(
        Effect.scoped,
        Effect.provide(loopLayer(cwd, locks, script)),
        Effect.timeout('30 seconds'),
      ),
    )

    expect(order).toEqual(['first written', 'second started'])

    expect(await readFile(join(cwd, 'fixture.txt'), 'utf8')).toBe('final\n')

    expect(
      events.flatMap((event) =>
        event._tag === 'ToolCallFinished'
          ? [{ nested: !!event.nested, outcome: event.outcome }]
          : [],
      ),
    ).toEqual([
      {
        nested: true,
        outcome: {
          _tag: 'Completed',
          content: 'Success. Updated the following files:\nM fixture.txt\n',
        },
      },
      {
        nested: false,
        outcome: {
          _tag: 'Completed',
          content: 'Script completed.\nSuccess. Updated the following files:\nM fixture.txt\n',
        },
      },
    ])
  }))
