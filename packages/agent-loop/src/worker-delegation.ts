import type { ThreadSettings } from '@harness/contracts/thread-settings'
import type { WorkerRole } from '@harness/contracts/worker-role'
import { Effect, Option } from 'effect'

import { captainIsolationRefusal, captainWorkerRefusal } from './captain-role.ts'
import type { DelegateRequest } from './delegate-tool.ts'
import { ModelProvider, ModelSettings, selectModelSettings } from './model-provider.ts'
import type { ModelCapability, ModelRequest } from './model-provider.ts'
import type { TaskCheckouts } from './task-checkouts.ts'
import { selectionRefusal, TaskDelegation } from './task-delegation.ts'
import { ToolFailure, ToolWorkingDirectory } from './tool-registry.ts'
import { AgentDefinitions, resolveWorkerRole } from './worker-role.ts'

type SettingChoices = {
  readonly [Field in keyof ThreadSettings]?: ThreadSettings[Field] | undefined
}

const workerSelection = (
  coordinator: ThreadSettings,
  role: SettingChoices,
  call: SettingChoices,
) => {
  const named = call.model ?? role.model

  const selection = {
    model: named ?? coordinator.model,
    thinking: call.thinking ?? role.thinking ?? coordinator.thinking,
    speed: call.speed ?? role.speed ?? coordinator.speed,
  }

  return { named, selection }
}

const selectWorkerSettings = (
  models: ReadonlyArray<ModelCapability>,
  { named, selection }: ReturnType<typeof workerSelection>,
) =>
  selectModelSettings(
    named === undefined ? models : models.filter(({ retired }) => retired !== true),
    selection,
  )

export const requiredOverrides = (
  models: ReadonlyArray<ModelCapability>,
  coordinator: ThreadSettings,
  role: SettingChoices,
) => {
  const assess = (
    call: SettingChoices,
    required: ReadonlyArray<keyof ThreadSettings>,
  ): Effect.Effect<ReadonlyArray<keyof ThreadSettings>> =>
    selectWorkerSettings(models, workerSelection(coordinator, role, call)).pipe(
      Effect.as(required),
      Effect.catchTag('InvalidModelSelection', ({ field, choices }) =>
        field === 'model' || choices.length === 0
          ? Effect.succeed([...required, 'model' as const])
          : assess({ ...call, [field]: choices[0] }, [...required, field]),
      ),
    )

  return assess({}, [])
}

const checkIsolation = (checkouts: TaskCheckouts | undefined, role: WorkerRole | undefined) => {
  if (checkouts === undefined) {
    return Effect.fail(new ToolFailure({ message: 'Isolated workers are not available here.' }))
  }

  return role?.readOnly
    ? Effect.fail(
        new ToolFailure({
          message:
            'A read-only worker changes no files, so it needs no worktree. Omit isolate, or choose a role that can write.',
        }),
      )
    : Effect.void
}

export const workerDelegation = Effect.gen(function* () {
  const delegation = Option.getOrUndefined(yield* Effect.serviceOption(TaskDelegation))
  const { readOnlyTools, captain } = yield* ModelSettings

  if (delegation === undefined || readOnlyTools) {
    return undefined
  }

  const definitions = yield* Effect.serviceOption(AgentDefinitions)
  const directories = yield* ToolWorkingDirectory
  const { models } = yield* ModelProvider

  const workerRefusal = (role: WorkerRole | undefined) => captainWorkerRefusal(captain, role)

  const plan = Effect.fnUntraced(function* (request: ModelRequest, call: DelegateRequest) {
    const { task, name } = call

    const chosen = yield* resolveWorkerRole(
      name,
      definitions,
      directories.forThread(request.threadId),
    )

    const refused =
      workerRefusal(chosen.role) ?? captainIsolationRefusal(captain, call.isolate === true)

    if (refused !== undefined) {
      return yield* new ToolFailure({ message: refused })
    }

    if (call.isolate) {
      yield* checkIsolation(delegation.checkouts, chosen.role)
    }

    const planned = workerSelection(request, chosen, call)

    const settings = yield* selectWorkerSettings(models, planned).pipe(
      Effect.mapError(
        (failure) =>
          new ToolFailure({ message: selectionRefusal(failure, planned.selection.model) }),
      ),
    )

    return { task, settings, ...(chosen.role && { role: chosen.role }) }
  })

  return { taskLimit: delegation.taskLimit, checkouts: delegation.checkouts, plan, workerRefusal }
})

export type WorkerDelegation = NonNullable<Effect.Success<typeof workerDelegation>>
