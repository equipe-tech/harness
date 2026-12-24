import { ThreadId } from '@harness/contracts/ids'
import { ThreadLocation, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from './services/WorkspaceClient.ts'
import { markThreadRead } from './thread-read.ts'

export const ThreadAction = Schema.Literals([
  'CopyReference',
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
  opening: Schema.Natural,
  location: Schema.NullOr(ThreadLocation),
})

export const ThreadActionFailure = Schema.Struct({
  id: ThreadId,
  action: ThreadAction,
  reason: Schema.NullOr(WorkspaceError.fields.reason),
})

export type ThreadActionFailure = typeof ThreadActionFailure.Type

export const threadActionFailureText = ({ action, reason }: ThreadActionFailure) => {
  if (reason === 'ReadOnly') {
    return 'This workspace is read-only.'
  }

  switch (action) {
    case 'CopyReference':
    case 'CopyPath':
    case 'CopyBranch':
      return 'Could not copy to the clipboard.'
    case 'Reveal':
      return reason === 'NotFound'
        ? 'The thread folder no longer exists.'
        : 'Could not open the thread folder.'
    case 'MarkUnread':
      return 'Could not mark the thread as unread.'
    case 'Pin':
      return 'Could not pin the thread.'
    case 'Unpin':
      return 'Could not unpin the thread.'
    default:
      return 'Could not change the thread.'
  }
}

export type ThreadMenu = typeof ThreadMenu.Type

const ThreadTitle = Schema.NonEmptyString

export class RenameThread extends Command.Service<RenameThread>()('workspace/RenameThread', {
  args: { id: ThreadId, title: ThreadTitle },
  error: WorkspaceError,
  mode: 'queue',
  group: ['id'],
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
  mode: 'queue',
  group: ['id'],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.PinThread(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export class MarkThreadRead extends Command.Service<MarkThreadRead>()('workspace/MarkThreadRead', {
  args: { id: ThreadId, sequence: Schema.Natural },
  error: WorkspaceError,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) =>
        markThreadRead(request).pipe(Effect.provideService(WorkspaceClient, client)),
    ),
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
  error: Schema.Literal('Denied'),
}) {
  static readonly layer = this.toLayer(({ text }) =>
    Effect.tryPromise({
      try: () => navigator.clipboard.writeText(text),
      catch: () => 'Denied' as const,
    }),
  )
}

export const threadOrganizationLayers = [
  RenameThread.layer,
  PinThread.layer,
  MarkThreadRead.layer,
  MarkThreadUnread.layer,
  GetThreadLocation.layer,
  RevealThreadFolder.layer,
  CopyText.layer,
] as const
