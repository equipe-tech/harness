import { ThreadId } from '@harness/contracts/ids'
import { ThreadLocation, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from './services/WorkspaceClient.ts'

export const ThreadAction = Schema.Literals([
  'CopyPath',
  'CopyBranch',
  'Rename',
  'MarkUnread',
  'Pin',
  'Unpin',
  'Reveal',
])

export type ThreadAction = typeof ThreadAction.Type

export const ThreadMenu = Schema.Struct({
  id: ThreadId,
  location: Schema.NullOr(ThreadLocation),
})

export type ThreadMenu = typeof ThreadMenu.Type

const ThreadTitle = Schema.NonEmptyString

export class RenameThread extends Command.Service<RenameThread>()('workspace/RenameThread', {
  args: { id: ThreadId, title: ThreadTitle },
  error: WorkspaceError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.RenameThread(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export class PinThread extends Command.Service<PinThread>()('workspace/PinThread', {
  args: { id: ThreadId, pinned: Schema.Boolean },
  error: WorkspaceError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.PinThread(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export class MarkThreadUnread extends Command.Service<MarkThreadUnread>()(
  'workspace/MarkThreadUnread',
  { args: { id: ThreadId }, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.MarkThreadUnread(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export class GetThreadLocation extends Command.Service<GetThreadLocation>()(
  'workspace/GetThreadLocation',
  { args: { id: ThreadId }, success: ThreadLocation, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.GetThreadLocation(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export class RevealThreadFolder extends Command.Service<RevealThreadFolder>()(
  'workspace/RevealThreadFolder',
  { args: { id: ThreadId }, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.RevealThreadFolder(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export class CopyText extends Command.Service<CopyText>()('workspace/CopyText', {
  args: { text: Schema.String },
}) {
  static readonly layer = this.toLayer(({ text }) =>
    Effect.tryPromise(() => navigator.clipboard.writeText(text)).pipe(Effect.ignore),
  )
}

export const threadOrganizationLayers = [
  RenameThread.layer,
  PinThread.layer,
  MarkThreadUnread.layer,
  GetThreadLocation.layer,
  RevealThreadFolder.layer,
  CopyText.layer,
] as const
