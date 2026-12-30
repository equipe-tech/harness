import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { TaskDelegation } from '@harness/agent-loop/task-delegation'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolRegistry } from '@harness/agent-loop/tool-registry'
import { ThreadId, InputId, RunId, ResponseId, ToolCallId } from '@harness/contracts/ids'
import { RunObserver } from '@harness/thread-runtime/run-observation'
import {
  harnessRuntimeLayer,
  runtimeToolDefinitions,
  ThreadCatalog,
  threadCatalogLayer,
  workToolServices,
} from '@harness/thread-runtime/thread-runtime'
import { makeWorkToolsLayer } from '@harness/tools/work-tools'
import { Context, Effect, FileSystem, Layer, Option, Schema, Stream } from 'effect'

import {
  exec,
  scriptedProvider,
  responseEnded,
  stop,
  withOtherProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { imageAttachment } from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { boardTool } from './board-tool.ts'
import { makeRenameBranch } from './rename-branch.ts'
import { run } from './scenario.test-utils.ts'
import { clipTarget, toolTargets } from './tool-step.ts'
import { WorktreeReclaim, worktreeReclaimLayer } from './worktree-reclaim.ts'

const SchemaNode = Schema.Struct({
  properties: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  anyOf: Schema.optionalKey(Schema.Array(Schema.Unknown)),
})

const decodeNode = Schema.decodeUnknownOption(SchemaNode)

const inputKeys = (schema: unknown): ReadonlyArray<string> =>
  Option.match(decodeNode(schema), {
    onNone: () => [],
    onSome: ({ properties, anyOf }) => [
      ...Object.keys(properties ?? {}),
      ...(anyOf ?? []).flatMap(inputKeys),
    ],
  })

const registeredTools = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-tool-step-' })
  const database = join(directory, 'threads.sqlite')

  const services = yield* Layer.build(
    worktreeReclaimLayer().pipe(
      Layer.provideMerge(threadCatalogLayer(database)),
      Layer.provide(BunServices.layer),
    ),
  )

  const renameBranch = makeRenameBranch(
    Context.get(services, ThreadCatalog),
    Context.get(services, WorktreeReclaim),
  )

  const work = yield* Effect.map(ToolRegistry, ({ definitions }) => definitions).pipe(
    Effect.provide(
      makeWorkToolsLayer(renameBranch, boardTool).pipe(Layer.provide(BunServices.layer)),
    ),
    Effect.provide([ThreadStore.sqlite(database), workToolServices(database)]),
  )

  const { coordinator, worker, loop } = yield* runtimeToolDefinitions(
    database,
    withOtherProvider,
    renameBranch,
    { tool: boardTool, enabled: () => true },
  )

  return {
    tools: new Map(
      [...work, ...coordinator].map(({ name, inputSchema }) => [name, inputKeys(inputSchema)]),
    ),
    database,
    directory,
    loop,
    workerDescription: worker.find(({ name }) => name === 'exec')?.description ?? '',
    description: coordinator.find(({ name }) => name === 'exec')?.description ?? '',
  }
})

test('fits all server tools in the Claude exec description', async () => {
  const { description, workerDescription } = await run(registeredTools)

  expect(description).toContain('tools.rename_branch(')
  expect(description).toContain('tools.board(')
  expect(workerDescription).not.toContain('rename_branch')
  expect(workerDescription).not.toContain('tools.board(')
  expect(workerDescription).toContain('tools.read(')

  expect(Buffer.byteLength(description)).toBeLessThanOrEqual(2500)
})

test('exposes branch renaming only to a coordinator cell using the same installed registry', async () => {
  const result = await run(
    Effect.gen(function* () {
      const { database, directory, loop } = yield* registeredTools

      const inspect = (coordinator: boolean) =>
        Effect.gen(function* () {
          const id = ThreadId.make(coordinator ? 'coordinator' : 'worker')

          const provider = scriptedProvider([
            () =>
              Stream.make(
                exec('inspect', '[api().includes("rename_branch"),typeof tools.rename_branch]'),
                responseEnded('ToolUse'),
              ),
            stop,
          ])

          const runtime = harnessRuntimeLayer(
            database,
            directory,
            {
              model: 'stub',
              thinking: 'off',
              speed: 'standard',
              systemPrompt: 'Inspect the available work tools.',
            },
            loop,
          ).pipe(
            Layer.provide([
              RunObserver.silent,
              provider.layer,
              workToolServices(database),
              coordinator ? TaskDelegation.layer() : Layer.empty,
            ]),
          )

          yield* Effect.gen(function* () {
            const agent = yield* AgentLoop

            yield* agent.submit(id, 'List my tools.', 'Interrupt')

            yield* agent.run(id)
          }).pipe(Effect.provide(runtime))

          return provider.requestAt(1).messages.at(-1)
        })

      return [yield* inspect(true), yield* inspect(false)]
    }),
  )

  expect(result).toMatchObject([
    { outcome: { _tag: 'Completed', content: 'Script completed.\n[true,"function"]' } },
    { outcome: { _tag: 'Completed', content: 'Script completed.\n[false,"undefined"]' } },
  ])
})

test('describes every registered tool by keys of its own input schema', async () => {
  const { tools } = await run(registeredTools)

  const untracked = [...tools.keys()].filter((name) => !toolTargets.has(name))

  const unknownKeys = [...toolTargets].flatMap(([name, { keys }]) =>
    keys.filter((key) => !(tools.get(name) ?? []).includes(key)).map((key) => `${name}.${key}`),
  )

  expect({ untracked, unknownKeys }).toEqual({ untracked: [], unknownKeys: [] })
})

const inspectReferences = () =>
  Stream.make(
    exec(
      'history',
      `
      for (const sequence of [1,9]) {
        try {
          const value = await tools.recall({log:{thread:"purchase%2FQ1"},sequence})
          text(value.split("\\n\\n").slice(1).join("\\n\\n"))
        } catch {
          text('denied')
        }
      }
      for (const thread of ['purchase%2FQ1','foreign','worker']) {
        try {
          const result = JSON.parse(await tools.recall({log:{thread,search:"cafe"}}))
          text([result.thread, result.events.map(item => [item.sequence, item.text])])
          for (const sequence of [5, 3, 4, 7]) {
            try {
              const value = await tools.recall({log:{thread},sequence,offset:501})
              text(value.split("\\n").at(-1))
            } catch {
              text('unavailable')
            }
          }
        } catch {
          text('denied')
        }
      }
    `,
    ),
    responseEnded('ToolUse'),
  )

test('reads referenced user decisions from another worktree only for the requesting run', async () => {
  const instruction = 'Check [[thread:purchase%2FQ1]] [[thread:foreign]] [[thread:worker]]'

  const result = await run(
    Effect.gen(function* () {
      const { database, directory, loop } = yield* registeredTools
      const services = yield* Layer.build(threadCatalogLayer(database))
      const catalog = Context.get(services, ThreadCatalog)

      const settings = {
        model: 'stub',
        thinking: 'off',
        speed: 'standard',
        systemPrompt: 'Check the prior order.',
      } as const

      const caller = yield* catalog.create({ ...settings, cwd: directory })

      const source = yield* catalog.create({
        ...settings,
        cwd: join(directory, 'feature'),
        project: directory,
        startId: ThreadId.make('purchase/Q1'),
      })

      yield* catalog.create({
        ...settings,
        cwd: join(directory, 'other'),
        startId: ThreadId.make('foreign'),
      })

      yield* catalog.prepareWorker(ThreadId.make('worker'), caller)

      const provider = scriptedProvider([inspectReferences, stop, inspectReferences, stop])

      const runtime = harnessRuntimeLayer(database, directory, settings, loop).pipe(
        Layer.provide([RunObserver.silent, provider.layer, workToolServices(database)]),
      )

      yield* Effect.gen(function* () {
        const store = yield* ThreadStore
        const agent = yield* AgentLoop
        const inputId = InputId.make('approved')
        const runId = RunId.make('initial')

        const first = {
          _tag: 'InputQueued',
          inputId,
          text: 'Café 17',
          delivery: 'Interrupt',
          attachments: [],
          mentions: [],
        } as const

        yield* store.appendBatch(source, [
          {
            ...first,
            attachments: [imageAttachment],
            mentions: [
              { start: 0, end: 4, target: { _tag: 'Worker', thread: ThreadId.make('hidden') } },
            ],
          },
          { _tag: 'InputAccepted', inputId, runId },
          {
            _tag: 'ItemCompleted',
            runId,
            responseId: ResponseId.make('suggestion'),
            item: { _tag: 'AssistantText', text: 'Café 88' },
          },
          { ...first, inputId: InputId.make('pending'), text: 'Café 29' + 'p'.repeat(501) },
          { ...first, inputId: InputId.make('long'), text: '🍵'.repeat(501) + 'approved' },
          { _tag: 'InputAccepted', inputId: InputId.make('long'), runId },
          { ...first, inputId: InputId.make('task:hidden'), text: 'q'.repeat(501) + 'excluded' },
          { _tag: 'InputAccepted', inputId: InputId.make('task:hidden'), runId },
          {
            _tag: 'QuestionAnswered',
            inputId: InputId.make('answer'),
            runId,
            toolCallId: ToolCallId.make('choose'),
            text: 'Which container?',
            reply: { _tag: 'Answered', answers: [{ choices: ['Large'], text: 'Crate 91' }] },
          },
        ])

        yield* agent.submit(caller, instruction, 'Interrupt')

        yield* agent.run(caller)

        yield* agent.submit(caller, 'Look again.', 'Interrupt')

        yield* agent.run(caller)
      }).pipe(Effect.provide(runtime))

      return {
        steps: [0, 1, 2, 3].map((index) => provider.requestAt(index).messages.at(-1)),
        historical: provider.requestAt(2).messages.find((entry) => entry._tag === 'UserMessage'),
      }
    }),
  )

  expect(result.steps).toMatchObject([
    { _tag: 'UserMessage', text: expect.stringContaining('tools.recall({log:{thread:"ID"') },
    {
      outcome: {
        _tag: 'Completed',
        content:
          'Script completed.\nCafé 17\nLarge, Crate 91\n["purchase%2FQ1",[[1,"Café 17"]]]\napproved\nunavailable\nunavailable\nunavailable\ndenied\ndenied',
      },
    },
    { _tag: 'UserMessage', text: 'Look again.' },
    {
      outcome: {
        _tag: 'Completed',
        content: 'Script completed.\ndenied\ndenied\ndenied\ndenied\ndenied',
      },
    },
  ])

  expect(result.steps[0]).toEqual(result.historical)
})

test('clips a target before an emoji instead of keeping half of it', () => {
  const task = 'a'.repeat(158)

  expect(clipTarget(`${task}\u{1f680} ship it`)).toBe(`${task}…`)
  expect(clipTarget(`${task.slice(1)}\u{1f680} ship it`)).toBe(`${task.slice(1)}\u{1f680}…`)
  expect(clipTarget(`${task}b ship it`)).toBe(`${task}b…`)
})
