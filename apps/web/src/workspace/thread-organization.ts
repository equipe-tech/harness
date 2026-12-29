import { ThreadId } from '@harness/contracts/ids'
import { ThreadLocation, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { Command } from 'effect/ui'

import { WorkspaceClient, workspaceCall, workspaceFailure } from './services/WorkspaceClient.ts'
import { markThreadRead } from './thread-read.ts'
import { ThreadWriteOrder } from './thread-write-order.ts'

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

export const ThreadSubmenu = Schema.Literals(['Copy', 'Group'])

export type ThreadSubmenu = typeof ThreadSubmenu.Type

export const ThreadMenu = Schema.Struct({
  id: ThreadId,
  context: Schema.Boolean,
  submenu: Schema.optionalKey(ThreadSubmenu),
  opening: Schema.Natural,
  location: Schema.NullOr(ThreadLocation),
})

export const ThreadActionFailure = Schema.Struct({
  id: ThreadId,
  action: Schema.Literals([...ThreadAction.literals, 'Place']),
  reason: Schema.NullOr(WorkspaceError.fields.reason),
})

export type ThreadActionFailure = typeof ThreadActionFailure.Type

const copyFailure = 'Could not copy to the clipboard.'

const failureText: Readonly<Record<ThreadActionFailure['action'], string>> = {
  CopyReference: copyFailure,
  CopyPath: copyFailure,
  CopyBranch: copyFailure,
  Reveal: 'Could not open the thread folder.',
  MarkUnread: 'Could not mark the thread as unread.',
  Pin: 'Could not pin the thread.',
  Unpin: 'Could not unpin the thread.',
  Rename: 'Could not change the thread.',
  Place: 'Could not move the thread.',
}

export const threadActionFailureText = ({ action, reason }: ThreadActionFailure) => {
  if (reason === 'ReadOnly') {
    return 'This workspace is read-only.'
  }

  if (action === 'Reveal' && reason === 'NotFound') {
    return 'The thread folder no longer exists.'
  }

  if (action === 'Place' && reason === 'InvalidSettings') {
    return 'The list changed. Move the thread again.'
  }

  return failureText[action]
}

export type ThreadMenu = typeof ThreadMenu.Type

export class RenameThread extends Command.Service<RenameThread>()('workspace/RenameThread', {
  args: { id: ThreadId, title: Schema.NonEmptyString },
  error: WorkspaceError,
  mode: 'queue',
  group: ['id'],
}) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.RenameThread))
}

export class PinThread extends Command.Service<PinThread>()('workspace/PinThread', {
  args: { id: ThreadId, pinned: Schema.Boolean },
  error: WorkspaceError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient
      const inOrder = yield* ThreadWriteOrder

      return (request) =>
        client.PinThread(request).pipe(Effect.mapError(workspaceFailure), inOrder([request.id]))
    }),
  ).pipe(Layer.provide(ThreadWriteOrder.layer))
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
  static readonly layer = this.toLayer(workspaceCall((client) => client.MarkThreadUnread))
}

export class GetThreadLocation extends Command.Service<GetThreadLocation>()(
  'workspace/GetThreadLocation',
  { args: { id: ThreadId }, success: ThreadLocation, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.GetThreadLocation))
}

export class RevealThreadFolder extends Command.Service<RevealThreadFolder>()(
  'workspace/RevealThreadFolder',
  { args: { id: ThreadId }, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.RevealThreadFolder))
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
