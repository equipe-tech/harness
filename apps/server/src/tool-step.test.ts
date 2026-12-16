import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolRegistry } from '@harness/agent-loop/tool-registry'
import {
  runtimeToolDefinitions,
  ThreadCatalog,
  threadCatalogLayer,
  workToolServices,
} from '@harness/thread-runtime/thread-runtime'
import { makeWorkToolsLayer } from '@harness/tools/work-tools'
import { Context, Effect, FileSystem, Layer, Option, Schema } from 'effect'

import { withOtherProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { makeRenameBranch } from './rename-branch.ts'
import { run } from './scenario.test-utils.ts'
import { toolTargets } from './tool-step.ts'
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
    Effect.provide(makeWorkToolsLayer(renameBranch).pipe(Layer.provide(BunServices.layer))),
    Effect.provide([ThreadStore.sqlite(database), workToolServices(database)]),
  )

  const { coordinator, worker } = yield* runtimeToolDefinitions(
    database,
    withOtherProvider,
    renameBranch,
  )

  return {
    tools: new Map(
      [...work, ...coordinator].map(({ name, inputSchema }) => [name, inputKeys(inputSchema)]),
    ),
    workerDescription: worker.find(({ name }) => name === 'exec')?.description ?? '',
    description: coordinator.find(({ name }) => name === 'exec')?.description ?? '',
  }
})

test('fits all server tools in the Claude exec description', async () => {
  const { description, workerDescription } = await run(registeredTools)

  expect(description).toContain('tools.rename_branch(')
  expect(workerDescription).not.toContain('rename_branch')
  expect(workerDescription).toContain('tools.read(')

  expect(Buffer.byteLength(description)).toBeLessThanOrEqual(2500)
})

test('describes every registered tool by keys of its own input schema', async () => {
  const { tools } = await run(registeredTools)

  const untracked = [...tools.keys()].filter((name) => !toolTargets.has(name))

  const unknownKeys = [...toolTargets].flatMap(([name, { keys }]) =>
    keys.filter((key) => !(tools.get(name) ?? []).includes(key)).map((key) => `${name}.${key}`),
  )

  expect({ untracked, unknownKeys }).toEqual({ untracked: [], unknownKeys: [] })
})
