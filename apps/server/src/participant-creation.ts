import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { AddParticipant } from '@harness/contracts/participants'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import {
  resolveModelSettings,
  resolveStoredModelSettings,
  resolveThreadAccount,
} from '@harness/thread-runtime/thread-settings'
import { Effect } from 'effect'
import type { Layer } from 'effect'

import { catalogThread } from './project-folders.ts'
import type { ThreadExecution } from './thread-execution.ts'
import { placementError } from './thread-startup.ts'
import { invalidSettings } from './workspace-unavailable.ts'
import type { WorktreeReclaim } from './worktree-reclaim.ts'

export const creationSettings =
  <E>(
    providers: (cwd: string) => Layer.Layer<ModelProvider, E>,
    execution: ThreadExecution['Service'],
  ) =>
  (cwd: string, request: CreateThread | AddParticipant, recovering = false) =>
    Effect.gen(function* () {
      const resolveSettings = recovering ? resolveStoredModelSettings : resolveModelSettings
      const selection = yield* resolveSettings(request).pipe(Effect.mapError(invalidSettings))
      const { models } = yield* ModelProvider

      if ('text' in request) {
        yield* execution.validateSubmission(
          {
            text: request.text,
            attachmentIds: request.attachmentIds ?? [],
            mentions: request.mentions ?? [],
          },
          models.some((model) => model.id === selection.model && model.imageInput),
        )
      }

      const account = yield* resolveThreadAccount(selection.model, request.account ?? null).pipe(
        Effect.mapError(() => new WorkspaceError({ reason: 'InvalidAccount' })),
      )

      return { models, chosen: { ...selection, ...(account !== null && { account }) } }
    }).pipe(
      Effect.provide(providers(cwd)),
      Effect.mapError((error) => (error instanceof WorkspaceError ? error : invalidSettings())),
    )

export const participantCreation = (
  catalog: ThreadCatalog['Service'],
  execution: ThreadExecution['Service'],
  reclaim: WorktreeReclaim['Service'],
  preparePrompt: (
    request: AddParticipant,
    project: string,
    cwd: string,
  ) => Effect.Effect<string, WorkspaceError>,
) => {
  const { participants } = catalog

  const commit = Effect.fnUntraced(function* (
    request: AddParticipant,
    checkout: Parameters<typeof participants.place>[1],
  ) {
    const created = yield* participants
      .place(request, checkout)
      .pipe(Effect.mapError(placementError))

    if (created) {
      execution.changes.publish(request.id, 'Interactive')

      execution.changes.publish(request.conversation, 'Interactive')
    }

    return request.id
  }, Effect.uninterruptible)

  return Effect.fnUntraced(function* (request: AddParticipant) {
    const target = yield* participants.prepare(request).pipe(Effect.mapError(placementError))

    if (target._tag === 'Saved') {
      return request.id
    }

    const { project, cwd } = target

    return yield* reclaim.shared(
      Effect.gen(function* () {
        yield* execution.checkout.use(cwd)

        const thread = yield* catalogThread(catalog, request.conversation)

        if (thread.cwd !== cwd || (thread.project ?? thread.cwd) !== project) {
          return yield* invalidSettings()
        }

        const verify = reclaim.recovery
          .inspect({ ...thread, id: request.conversation })
          .pipe(
            Effect.flatMap(({ failure }) =>
              failure === null ? Effect.void : Effect.fail(new WorkspaceError({ reason: failure })),
            ),
          )

        yield* verify

        const systemPrompt = yield* preparePrompt(request, project, cwd)

        yield* verify

        return yield* commit(request, { project, cwd, systemPrompt })
      }).pipe(Effect.scoped),
    )
  })
}
