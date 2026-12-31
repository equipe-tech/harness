import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Function, Option } from 'effect'

import type { CodeModeCells } from './code-mode-cells.ts'
import { codeModeCatalog, codeModeTools, loopCatalog } from './code-mode-tools.ts'
import type { LoopCatalog } from './code-mode-tools.ts'
import type { ModelCapability, ModelSettings } from './model-provider.ts'
import { coordinationScope } from './run-authority.ts'
import type { CoordinationScope } from './run-authority.ts'
import type { Run } from './run-response.ts'
import { sideChatRefusal } from './side-chat-role.ts'
import { pendingInterrupt } from './thread-control.ts'
import type { ThreadControl } from './thread-control.ts'
import { ThreadCoordination } from './thread-coordination.ts'
import type { ThreadStore } from './thread-store.ts'
import type { ToolOutputSpill } from './tool-output.ts'
import { makeToolPipeline } from './tool-pipeline.ts'
import {
  registryFileOperations,
  ToolRegistry,
  ToolWorkingDirectory,
  withDecide,
} from './tool-registry.ts'
import type { DecisionTool, Tool } from './tool-registry.ts'

type RequestOwner = {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly events: ReadonlyArray<ThreadEvent>
}

export const responseTools = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  settings: ModelSettings['Service'],
  models: ReadonlyArray<ModelCapability> | undefined,
  provided: LoopCatalog | undefined,
  cells: CodeModeCells['Service'],
  render: ToolOutputSpill['Service']['render'],
  decide?: DecisionTool,
) {
  const registry = yield* ToolRegistry
  const directories = yield* ToolWorkingDirectory
  const refusal = settings.sideChat && sideChatRefusal(settings.sideChat)

  const coordination = models
    ? Option.getOrUndefined(yield* Effect.serviceOption(ThreadCoordination))
    : undefined

  const base = loopCatalog(registry, settings, models, provided)

  const bind = (catalog: typeof base, tools: ToolRegistry['Service']) => {
    const nested = makeToolPipeline(store, tools, directories, undefined, !models, refusal)

    const pipeline = (
      threadId: ThreadId,
      run: Run,
      history: ReadonlyArray<ThreadEvent>,
      control: ThreadControl,
      proposal?: Tool,
    ) => {
      const owner = { threadId, runId: run.id }

      const direct = codeModeTools(cells, owner, history, catalog, render, (call, project) =>
        nested(threadId, run, call, project, pendingInterrupt(control, run)),
      )

      const handlers = ToolRegistry.make(proposal ? [...direct, proposal] : direct)

      return makeToolPipeline(store, handlers, directories, catalog.directCallError, false, refusal)
    }

    return { tools: models ? catalog.coordinator : catalog.worker, pipeline }
  }

  const bindings = Function.memoize((current: typeof base) => {
    const work = current.workTools(registry)

    const extend = (service: ThreadCoordination['Service'], scope: CoordinationScope) => {
      const catalog = codeModeCatalog(work.definitions, models, service, scope)

      return bind(catalog, catalog.workTools(registry))
    }

    return {
      standard: bind(current, work),
      scoped: coordination && {
        Full: extend(coordination, 'Full'),
        Notices: extend(coordination, 'Notices'),
      },
    }
  })

  bindings(base)

  const proposal = models && !settings.sideChat ? decide : undefined

  const select = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
    events: ReadonlyArray<ThreadEvent>,
    parent?: Partial<RequestOwner>,
  ) {
    const owner: RequestOwner = { threadId, runId, events, ...parent }
    const scope = coordinationScope(owner.events, owner.runId)

    const { standard, scoped } = bindings(
      provided && !settings.readOnlyTools
        ? loopCatalog(registry, settings, models, provided)
        : base,
    )

    const selected =
      scoped && coordination && scope && (yield* coordination.allowed(owner.threadId, owner.runId))
        ? scoped[scope]
        : standard

    return (access: Parameters<DecisionTool['bind']>[0] | undefined) => {
      if (!proposal || !access) {
        return selected
      }

      return {
        tools: withDecide(proposal.definition)(selected.tools),
        pipeline: (
          id: ThreadId,
          run: Run,
          history: ReadonlyArray<ThreadEvent>,
          control: ThreadControl,
        ) => selected.pipeline(id, run, history, control, proposal.bind(access)),
      }
    }
  })

  return {
    select,
    coordination,
    fileOperations: registryFileOperations(base.workTools(registry)),
    hasRecall: base.hasRecall,
    directories,
  }
})
