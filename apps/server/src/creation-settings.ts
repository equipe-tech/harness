import { ModelProvider } from '@harness/agent-loop/model-provider'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import {
  resolveModelSettings,
  resolveStoredModelSettings,
  resolveThreadAccount,
} from '@harness/thread-runtime/thread-settings'
import { Effect } from 'effect'
import type { Layer } from 'effect'

import type { ThreadExecution } from './thread-execution.ts'
import { invalidSettings } from './workspace-unavailable.ts'

export const creationSettings = <E>(
  request: CreateThread,
  recovering: boolean,
  execution: ThreadExecution['Service'],
  providers: (cwd: string) => Layer.Layer<ModelProvider, E>,
) =>
  Effect.gen(function* () {
    const resolveSettings = recovering ? resolveStoredModelSettings : resolveModelSettings

    const selection = yield* resolveSettings(request).pipe(Effect.mapError(invalidSettings))

    const { models } = yield* ModelProvider

    yield* execution.validateSubmission(
      {
        text: request.text,
        attachmentIds: request.attachmentIds ?? [],
        mentions: request.mentions ?? [],
      },
      models.some((model) => model.id === selection.model && model.imageInput),
    )

    const account = yield* resolveThreadAccount(selection.model, request.account ?? null).pipe(
      Effect.mapError(() => new WorkspaceError({ reason: 'InvalidAccount' })),
    )

    return { ...selection, models, ...(account !== null && { account }) }
  }).pipe(
    Effect.provide(providers(request.project)),
    Effect.mapError((error) => (error instanceof WorkspaceError ? error : invalidSettings())),
  )
