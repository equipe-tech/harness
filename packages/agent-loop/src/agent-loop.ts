import { Context, Effect, Layer, Option } from 'effect'
import type { Stream } from 'effect'

import { makeAgentKernel } from './agent-kernel.ts'
import type { AgentCommands } from './agent-kernel.ts'
import { AttachmentStore } from './attachment-store.ts'
import { CodeModeCells } from './code-mode-cells.ts'
import { codeModeCatalog, codeModeTools } from './code-mode-tools.ts'
import { instructionLoader } from './directory-instructions.ts'
import { ModelProvider, ModelSettings } from './model-provider.ts'
import { QuotaLedger } from './quota-ledger.ts'
import { replayableMemory } from './request-memory.ts'
import { makeAccountChoice } from './run-account.ts'
import { makeModelRequest } from './run-request.ts'
import { makeResponseRunner } from './run-response.ts'
import { TaskDelegation } from './task-delegation.ts'
import { makeTextDeltas } from './text-deltas.ts'
import type { TextDelta } from './text-deltas.ts'
import { ThreadStore } from './thread-store.ts'
import { ToolOutputSpill } from './tool-output.ts'
import { makeToolPipeline } from './tool-pipeline.ts'
import { registryFileOperations, ToolRegistry, ToolWorkingDirectory } from './tool-registry.ts'

type Catalog = (delegates: boolean) => ReturnType<typeof codeModeCatalog>

export type { AgentAttempt } from './agent-kernel.ts'

export { CellWorkerPool } from './cell-worker-pool.ts'

export { CommandSessionRecovery } from './run-recovery.ts'

export class AgentLoop extends Context.Service<
  AgentLoop,
  AgentCommands & { readonly deltas: Stream.Stream<TextDelta> }
>()('@harness/agent-loop/AgentLoop') {
  static readonly make = (provided?: Catalog) =>
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const attachments = Option.getOrUndefined(yield* Effect.serviceOption(AttachmentStore))
      const delegation = Option.getOrUndefined(yield* Effect.serviceOption(TaskDelegation))
      const provider = yield* ModelProvider
      const quota = yield* QuotaLedger
      const registry = yield* ToolRegistry
      const directories = yield* ToolWorkingDirectory
      const output = yield* ToolOutputSpill
      const settings = yield* ModelSettings
      const memory = yield* replayableMemory(provider, settings.model)
      const cells = yield* CodeModeCells.make
      const deltas = yield* makeTextDeltas
      const model = Option.fromUndefinedOr(provider.models.find(({ id }) => id === settings.model))

      const catalog =
        provided?.(!!delegation) ??
        codeModeCatalog(registry.definitions, delegation && provider.models)

      const tools = delegation ? catalog.coordinator : catalog.worker
      const workTools = catalog.workTools(registry)
      const nested = makeToolPipeline(store, workTools, directories)

      const fileOperations = registryFileOperations(workTools)
      const loadInstructions = yield* instructionLoader(store, directories, fileOperations)

      const accounts = makeAccountChoice(provider, quota, model, settings.preferredAccount)

      const prepareRequest = makeModelRequest(
        store,
        settings,
        model,
        { tools, fileOperations, hasRecall: catalog.hasRecall },
        attachments?.read,
        accounts,
        loadInstructions,
        memory,
      )

      const imageInput = Option.exists(model, (capability) => capability.imageInput)

      const streamResponse = makeResponseRunner(
        store,
        provider,
        output.project,
        deltas.publish,
        quota.observe,
        delegation?.taskLimit,
      )

      const commands = yield* makeAgentKernel(
        {
          store,
          cells,
          accounts,
          prepareRequest,
          streamResponse,
          project: output.project,
          releaseSession: provider.releaseSession,
          discardExchange: (threadId) =>
            provider.discardToolExchange?.({ threadId, model: settings.model }) ?? Effect.void,
          toolsFor: (threadId, run, history, interrupt) => {
            const owner = { threadId, runId: run.id }

            const direct = ToolRegistry.make(
              codeModeTools(cells, owner, history, catalog, output.render, (call, project) =>
                nested(threadId, run, call, project, interrupt()),
              ),
            )

            return makeToolPipeline(store, direct, directories, catalog.directCallError)
          },
        },
        imageInput,
        attachments,
      )

      return AgentLoop.of({ ...commands, deltas: deltas.stream })
    })

  static readonly layerWithCatalog = (catalog?: Catalog) =>
    Layer.effect(AgentLoop, AgentLoop.make(catalog))

  static readonly layer = AgentLoop.layerWithCatalog()
}
