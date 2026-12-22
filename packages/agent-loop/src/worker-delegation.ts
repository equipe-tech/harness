import { Effect, Option } from 'effect'

import { ModelProvider, ModelSettings, selectModelSettings } from './model-provider.ts'
import type { ModelRequest } from './model-provider.ts'
import { selectionRefusal, TaskDelegation } from './task-delegation.ts'
import type { DelegateRequest } from './task-delegation.ts'
import { ToolFailure, ToolWorkingDirectory } from './tool-registry.ts'
import { AgentDefinitions, resolveWorkerRole } from './worker-role.ts'

export const workerDelegation = Effect.gen(function* () {
  const delegation = Option.getOrUndefined(yield* Effect.serviceOption(TaskDelegation))
  const { readOnlyTools } = yield* ModelSettings

  if (delegation === undefined || readOnlyTools) {
    return undefined
  }

  const definitions = yield* Effect.serviceOption(AgentDefinitions)
  const directories = yield* ToolWorkingDirectory
  const { models } = yield* ModelProvider

  const plan = Effect.fnUntraced(function* (
    request: ModelRequest,
    { task, name, model, thinking, speed }: DelegateRequest,
  ) {
    const chosen = yield* resolveWorkerRole(
      name,
      definitions,
      directories.forThread(request.threadId),
    )

    const named = model ?? chosen.model

    const selection = {
      model: named ?? request.model,
      thinking: thinking ?? chosen.thinking ?? request.thinking,
      speed: speed ?? chosen.speed ?? request.speed,
    }

    const settings = yield* selectModelSettings(
      named === undefined ? models : models.filter(({ retired }) => retired !== true),
      selection,
    ).pipe(
      Effect.mapError(
        (failure) => new ToolFailure({ message: selectionRefusal(failure, selection.model) }),
      ),
    )

    return { task, settings, ...(chosen.role && { role: chosen.role }) }
  })

  return { taskLimit: delegation.taskLimit, plan }
})

export type WorkerDelegation = NonNullable<Effect.Success<typeof workerDelegation>>
