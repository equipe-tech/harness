import { platform } from 'node:os'

import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadLocation } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Clock, Context, Effect, FileSystem, Layer, Option } from 'effect'

import { readCheckout } from './git-checkout.ts'
import { unavailable } from './workspace-unavailable.ts'

export class ThreadOrganization extends Context.Service<
  ThreadOrganization,
  {
    readonly rename: (id: ThreadId, title: string) => Effect.Effect<void, WorkspaceError>
    readonly pin: (id: ThreadId, pinned: boolean) => Effect.Effect<void, WorkspaceError>
    readonly markUnread: (id: ThreadId) => Effect.Effect<void, WorkspaceError>
    readonly location: (id: ThreadId) => Effect.Effect<ThreadLocation, WorkspaceError>
    readonly reveal: (id: ThreadId) => Effect.Effect<void, WorkspaceError>
  }
>()('@harness/server/ThreadOrganization') {
  static readonly readOnly = Layer.succeed(ThreadOrganization, {
    rename: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    pin: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    markUnread: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    location: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    reveal: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  })
}

const opener = (path: string) => {
  switch (platform()) {
    case 'darwin':
      return ['open', path]
    case 'win32':
      return ['explorer', path]
    default:
      return ['xdg-open', path]
  }
}

const openFolder = (path: string) =>
  Effect.tryPromise({
    try: () =>
      Bun.spawn(opener(path), { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }).exited,
    catch: unavailable,
  }).pipe(Effect.flatMap((code) => (code === 0 ? Effect.void : Effect.fail(unavailable()))))

const found = (updated: boolean) =>
  updated ? Effect.void : Effect.fail(new WorkspaceError({ reason: 'NotFound' }))

export const threadOrganizationLayer = Layer.effect(
  ThreadOrganization,
  Effect.gen(function* () {
    const catalog = yield* ThreadCatalog
    const fs = yield* FileSystem.FileSystem
    const { organization } = catalog

    const folder = (id: ThreadId) =>
      catalog.find(id).pipe(
        Effect.mapError(unavailable),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(new WorkspaceError({ reason: 'NotFound' })),
            onSome: ({ cwd }) => Effect.succeed(cwd),
          }),
        ),
      )

    return ThreadOrganization.of({
      rename: (id, title) =>
        organization.rename(id, title).pipe(Effect.mapError(unavailable), Effect.flatMap(found)),
      pin: (id, pinned) =>
        Effect.gen(function* () {
          const at = pinned ? yield* Clock.currentTimeMillis : null

          return yield* organization.pin(id, at).pipe(Effect.mapError(unavailable))
        }).pipe(Effect.flatMap(found)),
      markUnread: (id) =>
        organization.markUnread(id).pipe(Effect.mapError(unavailable), Effect.flatMap(found)),
      location: (id) =>
        folder(id).pipe(
          Effect.flatMap((path) =>
            readCheckout(path).pipe(
              Effect.map(({ branch }) => ({ path, branch: branch === '' ? null : branch })),
              Effect.provideService(FileSystem.FileSystem, fs),
            ),
          ),
        ),
      reveal: (id) =>
        folder(id).pipe(
          Effect.tap((path) =>
            fs.stat(path).pipe(
              Effect.map((info) => info.type === 'Directory'),
              Effect.orElseSucceed(() => false),
              Effect.flatMap((directory) =>
                directory ? Effect.void : Effect.fail(new WorkspaceError({ reason: 'NotFound' })),
              ),
            ),
          ),
          Effect.flatMap(openFolder),
        ),
    })
  }),
)
