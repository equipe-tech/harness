import { DeleteBackgroundCommand as DeleteRpc } from '@harness/contracts/background-command'
import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema, Stream, Struct } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Subscription } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { selectedId } from './app-queries.ts'
import { AppMessage } from './app-state.ts'
import {
  activeCommand,
  CommandSummary,
  removalState,
  sameCommand,
} from './workspace/background-commands.ts'
import {
  BackgroundWatch,
  WorkspaceClient,
  workspaceFailure,
} from './workspace/services/WorkspaceClient.ts'
import { closedCommandTab } from './workspace/worker-panel.ts'

export class DeleteBackgroundCommand extends Command.Service<DeleteBackgroundCommand>()(
  'workspace/DeleteBackgroundCommand',
  { args: DeleteRpc.payloadSchema.fields, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) =>
        client.DeleteBackgroundCommand(request).pipe(Effect.mapError(workspaceFailure)),
    ),
  )
}

const sameList = Schema.toEquivalence(Schema.Array(CommandSummary))

export const commandSubscription = (id: ThreadId | undefined, attempt: number) =>
  id !== undefined &&
  Subscription.make('background-commands', [id, attempt], ([thread]) =>
    Stream.unwrap(Effect.map(BackgroundWatch, (watch) => watch.commands(thread))).pipe(
      Stream.map((rows) => rows.map((row) => Struct.omit(row, ['lastLine']))),
      Stream.changesWith(sameList),
      Stream.map((commands) =>
        AppMessage.ReceivedCommands({ id: thread, commands, failed: false }),
      ),
      Stream.catch(() =>
        Stream.make(AppMessage.ReceivedCommands({ id: thread, commands: [], failed: true })),
      ),
    ),
  )

const received = AppDef.update('ReceivedCommands', ($, { id, commands, failed }) => {
  if (selectedId($.queries.workspace, $.model, $.props.selected) !== id) {
    return $.model
  }

  const previous = $.model.commandList

  const removals =
    previous?.id === id
      ? previous.removals.filter((item) => commands.some((command) => sameCommand(command, item)))
      : []

  return $.evolve({
    commandList: { id, commands, removals, failed },
    workerPanel: (panel) => {
      const next =
        panel.command && !commands.some((item) => sameCommand(item, panel.command))
          ? closedCommandTab(panel)
          : panel

      return next.tray === 'Commands' && !commands.some(activeCommand)
        ? { ...next, tray: null }
        : next
    },
  })
})

const requested = AppDef.update('RequestedCommandDeletion', ($, { id, target }) => {
  const { commandList } = $.model
  const workspace = $.queries.workspace

  if (
    !AsyncResult.isSuccess(workspace) ||
    workspace.value.preview ||
    selectedId(workspace, $.model, $.props.selected) !== id ||
    commandList?.id !== id ||
    !commandList.commands.some((item) => sameCommand(item, target)) ||
    removalState(commandList, target) === 'Pending'
  ) {
    return $.model
  }

  const request = $.model.commandRequest + 1
  const other = commandList.removals.filter((item) => !sameCommand(item, target))

  return $.evolve({
    commandRequest: request,
    commandList: { ...commandList, removals: [...other, { ...target, request, state: 'Pending' }] },
  }).run(
    DeleteBackgroundCommand.make({ id, commandId: target.id, startedAt: target.startedAt }).pipe(
      Command.match({
        onSuccess: () => Component.noop,
        onFailure: () => AppMessage.FailedCommandDeletion({ id, target, request }),
      }),
    ),
  )
})

export const commandUpdates = {
  ReceivedCommands: received,
  RequestedCommandDeletion: requested,
  FailedCommandDeletion: AppDef.update('FailedCommandDeletion', ($, { id, target, request }) => {
    const list = $.model.commandList

    if (list?.id !== id || !list.removals.some((item) => item.request === request)) {
      return $.model
    }

    return $.evolve({
      commandList: {
        ...list,
        removals: list.removals.map((item) =>
          sameCommand(item, target) ? { ...item, state: 'Failed' } : item,
        ),
      },
    })
  }),
}
