import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { codeModeCatalog } from '@harness/agent-loop/code-mode-tools'
import type { ModelCapability } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ToolFailure, ToolRegistry } from '@harness/agent-loop/tool-registry'
import type { Tool } from '@harness/agent-loop/tool-registry'
import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import {
  runtimeToolDefinitions,
  trackThreadRun,
  withThreadLock,
  workToolServices,
} from '@harness/thread-runtime/thread-runtime'
import type { RuntimeLoop } from '@harness/thread-runtime/thread-runtime'
import { makeWorkToolsLayer } from '@harness/tools/work-tools'
import { Deferred, Effect, FileSystem, Layer, Option } from 'effect'

import { CellWorkerFactory } from '../../../packages/agent-loop/src/cell-runtime.ts'
import { makeServerBundle } from '../../desktop/scripts/server-bundle.ts'
import { attemptReads, runAttempt, storedThread } from '../src/thread-attempt.ts'
import type { Attempt } from '../src/thread-attempt.ts'
import type { makeThreadEnvironment } from '../src/thread-environment.ts'
import { execCode } from './agent-loop-workload.ts'

export type ToolVariant = 'code-mode' | 'simulated'

export type CellWorkerVariant = 'source' | 'bundled'

const bundledCellWorker = (directory: string) =>
  Effect.gen(function* () {
    const build = yield* Effect.promise(() => makeServerBundle(directory).cellWorker())
    const [output] = build.outputs

    if (!build.success || output === undefined) {
      return yield* Effect.die(
        new Error(`Could not bundle the cell worker: ${build.logs.join('\n')}`),
      )
    }

    const bundle = Bun.pathToFileURL(output.path)

    return () => new Worker(bundle, { smol: true })
  })

export const withCellWorker =
  (variant: CellWorkerVariant, directory: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    variant === 'source'
      ? effect
      : Effect.flatMap(bundledCellWorker(directory), (factory) =>
          Effect.provideService(effect, CellWorkerFactory, factory),
        )

type Catalog = ReturnType<typeof codeModeCatalog>

const simulatedExec = (catalog: Catalog, output: string): Catalog => ({
  ...catalog,
  exec: {
    definition: catalog.exec.definition,
    bind: () =>
      catalog.exec.bind(({ code }) =>
        code === execCode
          ? Effect.succeed(output)
          : Effect.fail(new ToolFailure({ message: `Unexpected script: ${code}` })),
      ),
  },
})

const simulatedToolLoop = (
  database: string,
  models: ReadonlyArray<ModelCapability>,
  renameBranch: Tool,
  output: string,
) => {
  const registry = makeWorkToolsLayer(renameBranch).pipe(Layer.provide(BunServices.layer))

  return Effect.map(ToolRegistry, ({ definitions }) => {
    const catalog = simulatedExec(codeModeCatalog(definitions, models), output)

    const worker = simulatedExec(
      codeModeCatalog(definitions.filter(({ name }) => name !== renameBranch.definition.name)),
      output,
    )

    return AgentLoop.layerWithCatalog((delegates) => (delegates ? catalog : worker)).pipe(
      Layer.provide(registry),
    )
  }).pipe(
    Effect.provide(registry),
    Effect.provide([ThreadStore.sqlite(database), workToolServices(database)]),
  )
}

export const toolLoop = (
  variant: ToolVariant,
  database: string,
  models: ReadonlyArray<ModelCapability>,
  renameBranch: Tool,
  simulatedOutput: string,
): Effect.Effect<RuntimeLoop, unknown> =>
  variant === 'code-mode'
    ? Effect.map(runtimeToolDefinitions(database, models, renameBranch), ({ loop }) => loop)
    : simulatedToolLoop(database, models, renameBranch, simulatedOutput)

export type TurnServices = {
  readonly database: string
  readonly home: string
  readonly environment: Effect.Success<ReturnType<typeof makeThreadEnvironment>>
}

export const runTurn = (
  { database, home, environment }: TurnServices,
  threadId: ThreadId,
  text: string,
  runtimeReady: () => void,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const attempt: Attempt = {
      _tag: 'Input',
      request: { id: threadId, inputId: InputId.make(crypto.randomUUID()), text },
      account: undefined,
      mentions: undefined,
      accepted: Deferred.makeUnsafe<InputId, WorkspaceError>(),
    }

    const own = Effect.gen(function* () {
      const found = yield* storedThread(database, threadId)

      if (Option.isNone(found)) {
        return yield* Effect.die(new Error(`Thread ${threadId} is missing from the catalog`))
      }

      const context = yield* environment.runtime(found.value)

      runtimeReady()

      yield* trackThreadRun(
        database,
        threadId,
        runAttempt(
          database,
          fs,
          home,
        )(attempt, found.value).pipe(Effect.provideContext(context), attemptReads(attempt)),
      )
    }).pipe(Effect.scoped)

    yield* withThreadLock(database, threadId, own)

    return yield* Deferred.await(attempt.accepted)
  })
