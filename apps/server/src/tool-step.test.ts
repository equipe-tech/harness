import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolRegistry } from '@harness/agent-loop/tool-registry'
import { runtimeToolDefinitions, workToolServices } from '@harness/thread-runtime/thread-runtime'
import { workToolsLayer } from '@harness/tools/work-tools'
import { Effect, FileSystem, Layer, Option, Schema } from 'effect'

import { withOtherProvider } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { run } from './scenario.test-utils.ts'
import { toolTargets } from './tool-step.ts'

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

  const work = yield* Effect.map(ToolRegistry, ({ definitions }) => definitions).pipe(
    Effect.provide(workToolsLayer.pipe(Layer.provide(BunServices.layer))),
    Effect.provide([ThreadStore.sqlite(database), workToolServices(database)]),
  )

  const { coordinator } = yield* runtimeToolDefinitions(database, withOtherProvider)

  return new Map(
    [...work, ...coordinator].map(({ name, inputSchema }) => [name, inputKeys(inputSchema)]),
  )
})

test('describes every registered tool by keys of its own input schema', async () => {
  const tools = await run(registeredTools)

  const untracked = [...tools.keys()].filter((name) => !toolTargets.has(name))

  const unknownKeys = [...toolTargets].flatMap(([name, { keys }]) =>
    keys.filter((key) => !(tools.get(name) ?? []).includes(key)).map((key) => `${name}.${key}`),
  )

  expect({ untracked, unknownKeys }).toEqual({ untracked: [], unknownKeys: [] })
})
