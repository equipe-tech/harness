import { DeleteBackgroundCommand as DeleteRpc } from '@harness/contracts/background-command'
import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Subscription } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { selectedId } from './app-queries.ts'
import { AppMessage, commandListFor } from './app-state.ts'
import { activeCommand, removalState, sameCommand } from './workspace/background-commands.ts'
import { BackgroundWatch } from './workspace/services/BackgroundWatch.ts'
import { WorkspaceClient, workspaceFailure } from './workspace/services/WorkspaceClient.ts'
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

export const commandSubscription = (id: ThreadId | undefined, attempt: number) =>
  id !== undefined &&
  Subscription.make('background-commands', [id, attempt], ([thread]) =>
    Stream.unwrap(Effect.map(BackgroundWatch, (watch) => watch.commands(thread))).pipe(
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

  return $.evolve({
    commandList: { id, commands, failed },
    commandRemovals: (removals) =>
      failed
        ? removals
        : removals.filter(
            (item) =>
              item.threadId !== id || commands.some((command) => sameCommand(command, item)),
          ),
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
  const commandList = commandListFor($.model, id)
  const workspace = $.queries.workspace

  if (
    !AsyncResult.isSuccess(workspace) ||
    workspace.value.preview ||
    selectedId(workspace, $.model, $.props.selected) !== id ||
    commandList === null ||
    !commandList.commands.some((item) => sameCommand(item, target)) ||
    removalState(commandList, target) === 'Pending'
  ) {
    return $.model
  }

  const request = $.model.commandRequest + 1

  const other = $.model.commandRemovals.filter(
    (item) => item.threadId !== id || !sameCommand(item, target),
  )

  return $.evolve({
    commandRequest: request,
    commandRemovals: [...other, { ...target, threadId: id, request, state: 'Pending' }],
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
    const removal = $.model.commandRemovals.find(
      (item) => item.threadId === id && item.request === request && sameCommand(item, target),
    )

    if (removal?.state !== 'Pending') {
      return $.model
    }

    return $.evolve({
      commandRemovals: (removals) =>
        removals.map((item) => (item === removal ? { ...item, state: 'Failed' } : item)),
    })
  }),
}
