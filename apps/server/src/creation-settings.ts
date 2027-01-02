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

export const creationSettings = <E>(
  request: CreateThread,
  providers: (cwd: string) => Layer.Layer<ModelProvider, E>,
  execution: ThreadExecution['Service'],
  recovering: boolean,
) =>
  Effect.gen(function* () {
    const settings = recovering ? resolveStoredModelSettings : resolveModelSettings
    const selection = yield* settings(request)
    const { models } = yield* ModelProvider

    const attachments = yield* execution.validateSubmission(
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

    return { ...selection, models, attachments, ...(account !== null && { account }) }
  }).pipe(
    Effect.provide(providers(request.project)),
    Effect.mapError((error) =>
      error instanceof WorkspaceError ? error : new WorkspaceError({ reason: 'InvalidSettings' }),
    ),
  )
