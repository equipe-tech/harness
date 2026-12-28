import type { ModelProvider } from '@harness/agent-loop/model-provider'
import { ThreadSettingsError } from '@harness/contracts/thread-settings'
import type { UpdateThreadSettings } from '@harness/contracts/thread-settings'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { isWorker, ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import type { ThreadAuthority, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import {
  resolveModelSettings,
  resolveThreadAccount,
  sameAccountSettings,
} from '@harness/thread-runtime/thread-settings'
import { Effect, Layer, Option } from 'effect'
import type { FileSystem } from 'effect'

import { fileError } from './checkout-repair-path.ts'
import { unavailable } from './workspace-unavailable.ts'

const invalidSelectionReasons = {
  model: 'InvalidModel',
  thinking: 'InvalidThinking',
  speed: 'InvalidSpeed',
} as const

export const threadSettingsUpdate =
  <E>(
    authority: ThreadAuthority,
    providers: (cwd: string) => Layer.Layer<ModelProvider, E>,
    catalogLayer: ReturnType<typeof threadCatalogLayer>,
    fs: FileSystem.FileSystem,
  ) =>
  ({ id, account: requestedAccount, ...changes }: UpdateThreadSettings) =>
    Effect.gen(function* () {
      const catalog = yield* ThreadCatalog

      const requested = Effect.flatMap(
        catalog.find(id),
        Option.match({
          onNone: () => Effect.fail(new WorkspaceError({ reason: 'NotFound' })),
          onSome: ({ cwd, model, thinking, speed, account, ...thread }) =>
            Effect.succeed({
              cwd,
              worker: isWorker(thread),
              saved: { model, thinking, speed, account },
              selection: { model, thinking, speed, ...changes },
              account: requestedAccount === undefined ? account : requestedAccount,
            }),
        }),
      )

      const { cwd, worker, saved, selection, account } = yield* requested

      if (sameAccountSettings(saved, { ...selection, account })) {
        return
      }

      if (worker) {
        return yield* new WorkspaceError({ reason: 'WorkerThread' })
      }

      const directory = yield* fs
        .stat(cwd)
        .pipe(
          Effect.mapError((error) =>
            error.reason._tag === 'NotFound'
              ? new WorkspaceError({ reason: 'WorkingDirectoryMissing' })
              : fileError(error),
          ),
        )

      if (directory.type !== 'Directory') {
        return yield* new WorkspaceError({ reason: 'WorkingDirectoryMissing' })
      }

      yield* authority
        .withOwnership(id, () =>
          Effect.gen(function* () {
            yield* catalog.ensureSettingsEditable(id)

            const current = yield* requested
            const provider = yield* Layer.build(providers(cwd)).pipe(Effect.mapError(unavailable))

            const chosen = yield* resolveModelSettings(current.selection).pipe(
              Effect.provideContext(provider),
            )

            const chosenAccount = yield* resolveThreadAccount(
              chosen.model,
              current.account,
              requestedAccount === undefined ? current.saved.model : undefined,
            ).pipe(Effect.provideContext(provider))

            yield* catalog.updateSettings(id, { ...chosen, account: chosenAccount })
          }).pipe(Effect.scoped),
        )
        .pipe(
          Effect.catchTag('ThreadLockError', ({ reason }) =>
            reason === 'Busy'
              ? catalog
                  .ensureSettingsEditable(id)
                  .pipe(Effect.andThen(Effect.fail(new WorkspaceError({ reason: 'Busy' }))))
              : Effect.fail(unavailable()),
          ),
        )
    }).pipe(
      Effect.provide(catalogLayer),
      Effect.mapError((error) => {
        switch (error._tag) {
          case 'WorkspaceError':
            return error
          case 'ThreadSettingsOpenRun':
            return new ThreadSettingsError({ reason: 'OpenRun' })
          case 'InvalidModelSelection':
            return new ThreadSettingsError({ reason: invalidSelectionReasons[error.field] })
          case 'InvalidAccountSelection':
            return new ThreadSettingsError({ reason: 'InvalidAccount' })
          default:
            return unavailable()
        }
      }),
    )
