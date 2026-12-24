import { platform } from 'node:os'
import { dirname } from 'node:path'

import type { ThreadId } from '@harness/contracts/ids'
import type { MessageFile } from '@harness/contracts/message-file'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadLocation } from '@harness/contracts/workspace-rpc'
import { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Clock, Context, Effect, FileSystem, Layer, Option } from 'effect'

import { readCheckout } from './git-checkout.ts'
import { makeMessageFiles } from './message-file.ts'
import { unavailable } from './workspace-unavailable.ts'

export class ThreadOrganization extends Context.Service<
  ThreadOrganization,
  {
    readonly rename: (
      id: ThreadId,
      title: string,
      source?: ThreadId,
    ) => Effect.Effect<void, WorkspaceError>
    readonly pin: (
      id: ThreadId,
      pinned: boolean,
      source?: ThreadId,
    ) => Effect.Effect<void, WorkspaceError>
    readonly markUnread: (id: ThreadId) => Effect.Effect<void, WorkspaceError>
    readonly location: (id: ThreadId) => Effect.Effect<ThreadLocation, WorkspaceError>
    readonly reveal: (id: ThreadId) => Effect.Effect<void, WorkspaceError>
    readonly getMessageFile: (
      id: ThreadId,
      path: string,
    ) => Effect.Effect<MessageFile, WorkspaceError>
    readonly revealMessageFile: (id: ThreadId, path: string) => Effect.Effect<void, WorkspaceError>
  }
>()('@harness/server/ThreadOrganization') {
  static readonly readOnly = Layer.succeed(ThreadOrganization, {
    rename: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    pin: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    markUnread: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    location: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    reveal: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    getMessageFile: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
    revealMessageFile: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  })
}

const opener = (path: string, kind: 'Folder' | 'File') => {
  switch (platform()) {
    case 'darwin':
      return kind === 'File' ? ['/usr/bin/open', '-R', path] : ['/usr/bin/open', path]
    case 'win32':
      return kind === 'File' ? ['explorer', '/select,', path] : ['explorer', path]
    default:
      return ['xdg-open', kind === 'File' ? dirname(path) : path]
  }
}

const startReveal = (path: string, kind: 'Folder' | 'File') =>
  Effect.acquireRelease(
    Effect.try({
      try: () =>
        Bun.spawn(opener(path, kind), { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }),
      catch: unavailable,
    }),
    (child) =>
      Effect.sync(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL')
        }
      }),
  ).pipe(
    Effect.map((child) =>
      Effect.tryPromise(() => child.exited).pipe(
        Effect.timeout('5 seconds'),
        Effect.mapError(unavailable),
        Effect.flatMap((code) => (code === 0 ? Effect.void : Effect.fail(unavailable()))),
      ),
    ),
  )

const found = (updated: boolean) =>
  updated ? Effect.void : Effect.fail(new WorkspaceError({ reason: 'NotFound' }))

const makeThreadOrganization = (database: string) =>
  Effect.gen(function* () {
    const catalog = yield* ThreadCatalog
    const fs = yield* FileSystem.FileSystem
    const files = yield* makeMessageFiles(database, (path) => startReveal(path, 'File'))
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
      ...files,
      rename: (id, title, source) =>
        organization
          .rename(id, title, source)
          .pipe(Effect.mapError(unavailable), Effect.flatMap(found)),
      pin: (id, pinned, source) =>
        Effect.gen(function* () {
          const at = pinned ? yield* Clock.currentTimeMillis : null

          return yield* organization.pin(id, at, source).pipe(Effect.mapError(unavailable))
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
          Effect.flatMap((path) => startReveal(path, 'Folder')),
          Effect.flatten,
          Effect.scoped,
        ),
    })
  })

export const threadOrganizationLayer = (database: string) =>
  Layer.effect(ThreadOrganization, makeThreadOrganization(database))
