import type { ModelProvider } from '@harness/agent-loop/model-provider'
import { ThreadSettingsError, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { UpdateThreadSettings } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog, withThreadLock } from '@harness/thread-runtime/thread-runtime'
import type { threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { resolveModelSettings, sameThreadSettings } from '@harness/thread-runtime/thread-settings'
import { Effect, FileSystem, Layer, Option } from 'effect'

const invalidSelectionReasons = {
  model: 'InvalidModel',
  thinking: 'InvalidThinking',
  speed: 'InvalidSpeed',
} as const

const unavailable = () => new WorkspaceError({ reason: 'Unavailable' })

export const threadSettingsUpdate =
  <E>(
    database: string,
    providers: (cwd: string) => Layer.Layer<ModelProvider, E>,
    catalogLayer: ReturnType<typeof threadCatalogLayer>,
    fs: FileSystem.FileSystem,
  ) =>
  ({ id, ...changes }: UpdateThreadSettings) =>
    Effect.gen(function* () {
      const catalog = yield* ThreadCatalog

      const requested = Effect.flatMap(
        catalog.find(id),
        Option.match({
          onNone: () => Effect.fail(new WorkspaceError({ reason: 'NotFound' })),
          onSome: ({ cwd, model, thinking, speed, toolMode }) =>
            Effect.succeed({
              cwd,
              saved: { model, thinking, speed, toolMode },
              selection: { model, thinking, speed, toolMode, ...changes },
            }),
        }),
      )

      const { cwd, saved, selection } = yield* requested

      if (sameThreadSettings(saved, selection)) {
        return
      }

      yield* fs.stat(cwd).pipe(
        Effect.filterOrFail(({ type }) => type === 'Directory'),
        Effect.mapError(() => new WorkspaceError({ reason: 'InvalidSettings' })),
      )

      yield* withThreadLock(
        database,
        id,
        Effect.gen(function* () {
          yield* catalog.ensureSettingsEditable(id)

          const current = yield* requested
          const provider = yield* Layer.build(providers(cwd)).pipe(Effect.mapError(unavailable))

          const chosen = yield* resolveModelSettings(current.selection).pipe(
            Effect.provideContext(provider),
          )

          yield* catalog.updateSettings(id, { ...chosen, toolMode: current.selection.toolMode })
        }).pipe(Effect.scoped),
      ).pipe(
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
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.mapError((error) => {
        switch (error._tag) {
          case 'WorkspaceError':
            return error
          case 'ThreadSettingsOpenRun':
            return new ThreadSettingsError({ reason: 'OpenRun' })
          case 'InvalidModelSelection':
            return new ThreadSettingsError({ reason: invalidSelectionReasons[error.field] })
          default:
            return unavailable()
        }
      }),
    )
