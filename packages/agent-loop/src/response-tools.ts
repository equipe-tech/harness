import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import { captainRefusal, captainRegistry } from './captain-role.ts'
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
import { ToolRegistry, ToolWorkingDirectory } from './tool-registry.ts'

type RequestOwner = {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly events: ReadonlyArray<ThreadEvent>
}

const settingsRefusal = ({ sideChat, captain }: ModelSettings['Service']) => {
  if (sideChat) {
    return sideChatRefusal(sideChat, captain)
  }

  return captain && captainRefusal(captain)
}

export const responseTools = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  settings: ModelSettings['Service'],
  models: ReadonlyArray<ModelCapability> | undefined,
  provided: LoopCatalog | undefined,
  cells: CodeModeCells['Service'],
  render: ToolOutputSpill['Service']['render'],
) {
  const registry = captainRegistry(yield* ToolRegistry, settings.captain)
  const directories = yield* ToolWorkingDirectory
  const refusal = settingsRefusal(settings)

  const coordination = models
    ? Option.getOrUndefined(yield* Effect.serviceOption(ThreadCoordination))
    : undefined

  const base = loopCatalog(registry, settings, models, provided)
  const work = base.workTools(registry)

  const bind = (catalog: typeof base, tools: ToolRegistry['Service']) => {
    const nested = makeToolPipeline(store, tools, directories, undefined, !models, refusal)

    const pipeline = (
      threadId: ThreadId,
      run: Run,
      history: ReadonlyArray<ThreadEvent>,
      control: ThreadControl,
    ) => {
      const owner = { threadId, runId: run.id }

      const direct = ToolRegistry.make(
        codeModeTools(cells, owner, history, catalog, render, (call, project) =>
          nested(threadId, run, call, project, pendingInterrupt(control, run)),
        ),
      )

      return makeToolPipeline(store, direct, directories, catalog.directCallError, false, refusal)
    }

    return { tools: models ? catalog.coordinator : catalog.worker, pipeline }
  }

  const standard = bind(base, work)

  const extend = (service: ThreadCoordination['Service'], scope: CoordinationScope) => {
    const toolsFor = (member: boolean) => {
      const catalog = codeModeCatalog(
        work.definitions,
        models,
        service,
        scope,
        member,
        settings.captain,
      )

      return bind(catalog, catalog.workTools(registry))
    }

    return { Requests: toolsFor(false), Room: toolsFor(true) }
  }

  const scoped = coordination && {
    Full: extend(coordination, 'Full'),
    Notices: extend(coordination, 'Notices'),
  }

  const select = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
    events: ReadonlyArray<ThreadEvent>,
    parent?: Partial<RequestOwner>,
  ) {
    const owner: RequestOwner = { threadId, runId, events, ...parent }
    const scope = coordinationScope(owner.events, owner.runId)

    if (!scoped || !coordination || !scope) {
      return standard
    }

    const access = yield* coordination.allowed(owner.threadId, owner.runId)

    return access ? scoped[scope][access] : standard
  })

  return {
    select,
    coordination,
    fileOperations: work.fileOperations,
    hasRecall: base.hasRecall,
    directories,
  }
})
