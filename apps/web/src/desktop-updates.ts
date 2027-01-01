import type { DesktopNodeBridge } from '@harness/contracts/desktop-nodes'
import { DesktopUpdateInstallResult, DesktopUpdateState } from '@harness/contracts/desktop-update'
import type { DesktopUpdateInstall } from '@harness/contracts/desktop-update'
import { Effect, Option, Queue, Schema, Stream } from 'effect'
import { Command } from 'effect/ui'
import { Toaster } from 'effect/ui/kit'

import { WorkspaceClient } from './workspace/services/WorkspaceClient.ts'

type DesktopUpdateBridge = {
  readonly read: () => Promise<DesktopUpdateState>
  readonly check: () => Promise<void>
  readonly install: (
    request: typeof DesktopUpdateInstall.Type,
  ) => Promise<typeof DesktopUpdateInstallResult.Type>
  readonly subscribe: (listener: (state: DesktopUpdateState) => void) => () => void
}

declare global {
  var harnessDesktop:
    | {
        readonly nodes?: DesktopNodeBridge
        readonly updates?: DesktopUpdateBridge
        readonly onFlushDrafts?: (flush: () => Promise<boolean>) => () => void
      }
    | undefined
}

export const DesktopUpdate = Schema.Struct({
  state: DesktopUpdateState,
  pending: Schema.NullOr(Schema.Literals(['Check', 'Install', 'Restart'])),
  announced: Schema.Array(Schema.String),
})

export type DesktopUpdate = typeof DesktopUpdate.Type

export const desktopUpdateBridge = () => globalThis.harnessDesktop?.updates

const decodeState = Schema.decodeUnknownOption(DesktopUpdateState)

type Arrival = { readonly initial: boolean; readonly value: DesktopUpdateState | null }

export const desktopUpdateArrivals = (bridge: DesktopUpdateBridge) =>
  Stream.callback<Arrival>((queue) =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          bridge.subscribe((value) => {
            Queue.offerUnsafe(queue, { initial: false, value })
          }),
        ),
        (unsubscribe) => Effect.sync(unsubscribe),
      )

      const initial = yield* Effect.tryPromise(() => bridge.read()).pipe(
        Effect.orElseSucceed(() => null),
      )

      yield* Queue.offer(queue, { initial: true, value: initial })
    }),
  ).pipe(
    Stream.map(({ initial, value }) =>
      Option.map(decodeState(value), (state) => ({ initial, state })),
    ),
    Stream.filter(Option.isSome),
    Stream.map((arrival) => arrival.value),
  )

const decodeInstallResult = Schema.decodeUnknownOption(DesktopUpdateInstallResult)

const serverActiveRuns = Effect.gen(function* () {
  const client = yield* WorkspaceClient

  return client.GetServerStatus().pipe(
    Effect.timeout('2 seconds'),
    Effect.map((status) => status.activeRuns),
    Effect.orElseSucceed(() => null),
  )
})

export class CheckDesktopUpdate extends Command.Service<CheckDesktopUpdate>()(
  'desktop/CheckDesktopUpdate',
) {
  static readonly layer = this.toLayer(() => {
    const bridge = desktopUpdateBridge()

    return bridge === undefined
      ? Effect.void
      : Effect.tryPromise(() => bridge.check()).pipe(Effect.ignore)
  })
}

export class InstallDesktopUpdate extends Command.Service<InstallDesktopUpdate>()(
  'desktop/InstallDesktopUpdate',
  {
    args: { version: Schema.String },
    success: Schema.NullOr(DesktopUpdateInstallResult),
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(serverActiveRuns, (activeRuns) => ({ version }) => {
      const bridge = desktopUpdateBridge()

      if (bridge === undefined) {
        return Effect.succeed(null)
      }

      return activeRuns.pipe(
        Effect.flatMap((count) =>
          Effect.tryPromise(() => bridge.install({ version, activeRuns: count })),
        ),
        Effect.map((result) => Option.getOrNull(decodeInstallResult(result))),
        Effect.orElseSucceed(() => null),
      )
    }),
  )
}

export class AnnounceDesktopUpdate extends Command.Service<AnnounceDesktopUpdate>()(
  'desktop/AnnounceDesktopUpdate',
  {
    args: {
      key: Schema.String,
      title: Schema.String,
      description: Schema.optionalKey(Schema.String),
      type: Schema.String,
    },
    mode: 'switch',
    group: ['key'],
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Toaster,
      (toaster) =>
        ({ key, ...toast }) =>
          toaster
            .add({ id: key, ...toast })
            .pipe(Effect.andThen(Effect.never), Effect.ensuring(toaster.close(key))),
    ),
  )
}
