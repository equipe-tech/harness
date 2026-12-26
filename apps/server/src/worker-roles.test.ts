import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import { InputId } from '@harness/contracts/ids'
import {
  runtimeToolDefinitions,
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, FileSystem, Layer, Option, Stream } from 'effect'

import {
  assistantText,
  exec,
  responseEnded,
  scriptedProvider,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { capture, run, serve, threadProject } from './scenario.test-utils.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'

const patchOf = (file: string) => `*** Begin Patch\n*** Add File: ${file}\n+x\n*** End Patch`

const script = `
const attempt = async (call) => {
  try {
    await call()
    return 'ran'
  } catch {
    return 'refused'
  }
}
text(await attempt(() => tools.exec_command({ cmd: 'touch shell.txt' })))
text(await attempt(() => tools.apply_patch(${JSON.stringify(patchOf('nested.txt'))})))
text(await tools.read({ path: 'notes.txt' }))
text(JSON.stringify(api()))
`

const waitScript = `
text(JSON.stringify(api()).includes('watch') ? 'can watch' : 'cannot watch')
try {
  const job = await tools.background_command({ action: 'start', command: 'exec tail -f /dev/null', completion: 'resume' })
  text(job.status)
} catch (error) {
  text(String(error))
}
`

const wait = () => Stream.make(exec('wait', waitScript), responseEnded('ToolUse'))

test('takes the worker role from the thread, not from the input ID, when a command asks to resume', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()

  const provider = scriptedProvider([
    wait,
    () => Stream.make(toolCall('delegate', 'watch', { task: 'Watch.' }), responseEnded('ToolUse')),
    wait,
    () => Stream.make(assistantText('Refused.'), responseEnded()),
    capture(continued),
  ])

  await run(
    Effect.gen(function* () {
      const { database, id } = yield* threadProject
      const execution = yield* serve(database, provider)

      yield* execution.submit({ id, inputId: InputId.make('task:client'), text: 'Watch.' })

      yield* Deferred.await(continued)
    }),
  )

  expect(provider.requestAt(1).messages.at(-1)).toMatchObject({
    outcome: { _tag: 'Completed', content: expect.stringMatching(/can watch[\s\S]*running/u) },
  })

  expect(provider.requestAt(3).messages.at(-1)).toMatchObject({
    outcome: {
      _tag: 'Completed',
      content: expect.stringMatching(/cannot watch[\s\S]*completion "resume" is not available/u),
    },
  })
})

test('gives a read-only worker no way to run a command or patch a file', async () => {
  const continued = Deferred.makeUnsafe<ModelRequest>()

  const provider = scriptedProvider([
    () =>
      Stream.make(
        toolCall('delegate', 'review', { task: 'Review the notes.', name: 'reviewer' }),
        responseEnded('ToolUse'),
      ),
    () =>
      Stream.make(
        toolCall('apply_patch', 'direct', { input: patchOf('direct.txt') }),
        exec('probe', script),
        responseEnded('ToolUse'),
      ),
    () => Stream.make(assistantText('Reviewed.'), responseEnded()),
    (request) =>
      Stream.fromEffect(Deferred.succeed(continued, request)).pipe(
        Stream.drain,
        Stream.concat(Stream.make(responseEnded())),
      ),
  ])

  const result = await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { database, directory, cwd, id } = yield* threadProject
      const agents = join(cwd, '.agents', 'agents')

      yield* fs.makeDirectory(agents, { recursive: true })

      yield* fs.writeFileString(
        join(agents, 'reviewer.md'),
        '---\nreadonly: true\n---\nReview carefully.\n',
      )

      yield* fs.writeFileString(join(cwd, 'notes.txt'), 'Remember the notes.')

      const { loop } = yield* runtimeToolDefinitions(database, [])

      const execution = yield* Layer.build(
        threadExecutionLayer(
          database,
          yield* makeThreadAuthority,
          () => provider.layer,
          undefined,
          directory,
          undefined,
          loop,
        ).pipe(Layer.provide(BunServices.layer)),
      ).pipe(Effect.map(Context.get(ThreadExecution)))

      yield* execution.submit({ id, inputId: InputId.make('review'), text: 'Get a review.' })

      yield* Deferred.await(continued)

      const saved = yield* Effect.flatMap(ThreadCatalog, (catalog) =>
        catalog.find(provider.requestAt(1).threadId),
      ).pipe(Effect.provide(threadCatalogLayer(database)))

      const written = yield* Effect.forEach(['direct.txt', 'nested.txt', 'shell.txt'], (file) =>
        fs.exists(join(cwd, file)),
      )

      return { saved: Option.getOrThrow(saved), written }
    }),
  )

  const worker = provider.requestAt(1)

  expect(result.written).toEqual([false, false, false])
  expect(result.saved.readOnly).toBe(true)
  expect(worker.tools.map(({ name }) => name)).toEqual(['exec', 'wait', 'ask'])
  expect(worker.tools[0]?.description).toContain('tools.read')

  expect(worker.tools[0]?.description).not.toMatch(
    /apply_patch|exec_command|write_stdin|background/u,
  )

  expect(worker.systemPrompt.replace(/\n\nThis worker started on .*$/u, '')).toBe(
    `${provider.requestAt(0).systemPrompt}\n\n# Worker\n\nYou are a worker. Your coordinator, another agent, gave you this task. You cannot see its conversation. If you need a decision, call ask, and the coordinator answers. Your final message is the result that it receives. State what you did, what you checked, and what you could not verify.\n\n# Worker role: reviewer\n\nReview carefully.\n\nYou are a read-only worker. You have no shell and cannot change files. Report what you could not verify.`,
  )

  expect(
    provider.requestAt(2).messages.filter((message) => message._tag === 'ToolResult'),
  ).toMatchObject([
    { toolCallId: 'direct', outcome: { _tag: 'Failed', message: 'Unknown tool: apply_patch' } },
    {
      toolCallId: 'probe',
      outcome: {
        _tag: 'Completed',
        content:
          'Script completed.\nrefused\nrefused\nRemember the notes.\n["read","search","files","recall"]',
      },
    },
  ])
})
