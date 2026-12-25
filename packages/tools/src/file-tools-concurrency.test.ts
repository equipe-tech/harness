import { expect, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider, ModelSettings } from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolOutputSpill } from '@harness/agent-loop/tool-output'
import { defineTool, ToolRegistry, ToolWorkingDirectory } from '@harness/agent-loop/tool-registry'
import type { Tool } from '@harness/agent-loop/tool-registry'
import { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Layer, Schema, Stream } from 'effect'

import { exec, responseEnded, signal, stop } from '../../agent-loop/src/agent-loop.fixture.ts'
import { makeApplyPatch } from './apply-patch.ts'
import { FileMutationLocks } from './file-mutation-locks.ts'
import { read } from './read.ts'
import { withTemporaryDirectory } from './temporary-directory.test-utils.ts'

const patch = `*** Begin Patch
*** Update File: fixture.txt
@@
-old
+new
*** End Patch`

const loopLayer = (
  cwd: string,
  locks: Layer.Layer<FileMutationLocks>,
  tools: ReadonlyArray<Tool>,
) =>
  AgentLoop.layer.pipe(
    Layer.provide(QuotaLedger.discard),
    Layer.provideMerge([
      Layer.succeed(ModelProvider, {
        models: [],
        stream: (request) =>
          request.messages.some((message) => message._tag === 'ToolResult')
            ? stop()
            : Stream.make(
                exec(
                  'patch-and-read',
                  [
                    `const patched = tools.apply_patch(${JSON.stringify(patch)});`,
                    'await tools.entered({});',
                    'const reading = tools.read({ path: "fixture.txt" });',
                    'text(await tools.release({}));',
                    'text(await patched);',
                    'text(await reading);',
                  ].join('\n'),
                ),
                responseEnded('ToolUse'),
              ),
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

test('keeps read out of a live apply_patch while a no-lock tool can run', () =>
  withTemporaryDirectory(async (cwd) => {
    await writeFile(join(cwd, 'fixture.txt'), 'old\n')

    const entered = Deferred.makeUnsafe<void>()
    const release = Deferred.makeUnsafe<void>()

    const locks = Layer.effect(
      FileMutationLocks,
      Effect.map(FileMutationLocks, (underlying) => ({
        withPaths: (paths, work) =>
          underlying.withPaths(
            paths,
            signal(entered).pipe(Effect.andThen(Deferred.await(release)), Effect.andThen(work)),
          ),
      })),
    ).pipe(Layer.provide(FileMutationLocks.layer))

    const barrier = defineTool({
      name: 'release',
      description: 'Let the patch proceed.',
      outputSchema: Schema.Json,
      inputSchema: Schema.Record(Schema.String, Schema.Json),
      lockMode: 'none',
      run: () => signal(release).pipe(Effect.as('released')),
    })

    const patchEntered = defineTool({
      name: 'entered',
      description: 'Wait until the patch holds its file lock.',
      outputSchema: Schema.Json,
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
        Effect.provide(loopLayer(cwd, locks, [barrier, patchEntered])),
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
