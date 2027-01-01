import { ThreadId } from '@harness/contracts/ids'
import { TerminalTarget, UserTerminal } from '@harness/contracts/user-terminal'
import type { TerminalId } from '@harness/contracts/user-terminal'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Schema, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Subscription } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { selectedId } from './app-queries.ts'
import type { AppScope, H, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { terminalCloseDialog, terminalsView } from './workspace/components/Terminals.ts'
import type { TerminalActions, TerminalTab } from './workspace/components/Terminals.ts'
import { isRemote } from './workspace/environments.ts'
import { coversThread } from './workspace/inbox.ts'
import type { TerminalInput } from './workspace/services/TerminalInput.ts'
import { TerminalWatch } from './workspace/services/TerminalWatch.ts'
import type { WorkspaceClient } from './workspace/services/WorkspaceClient.ts'
import { workspaceCall } from './workspace/services/WorkspaceClient.ts'
import {
  terminalPanelFor,
  withOpened,
  withPicked,
  withTerminals,
} from './workspace/terminal-panel.ts'
import type { TerminalPanel } from './workspace/terminal-panel.ts'
import { isTerminalShortcut } from './workspace/terminal-shortcut.ts'
import { closedPanel, openedOverview, showsTerminals } from './workspace/worker-panel.ts'

export class OpenTerminal extends Command.Service<OpenTerminal>()('workspace/OpenTerminal', {
  args: { id: ThreadId, onlyFirst: Schema.optionalKey(Schema.Literal(true)) },
  success: UserTerminal,
  error: WorkspaceError,
}) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.OpenTerminal))
}

export class CloseTerminal extends Command.Service<CloseTerminal>()('workspace/CloseTerminal', {
  args: TerminalTarget.fields,
  error: WorkspaceError,
}) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.CloseTerminal))
}

export class RestartTerminal extends Command.Service<RestartTerminal>()(
  'workspace/RestartTerminal',
  { args: TerminalTarget.fields, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(workspaceCall((client) => client.RestartTerminal))
}

const hostsTerminals = (workspace: WorkspaceResult, thread: ThreadDetail | undefined) =>
  thread !== undefined &&
  AsyncResult.isSuccess(workspace) &&
  !workspace.value.preview &&
  !thread.starting &&
  thread.coordinator === undefined &&
  thread.archivedAt === undefined

export const terminalHost = ({ model, props, queries }: AppScope) => {
  const id = selectedId(queries.workspace, model, props.selected)
  const thread = AsyncResult.isSuccess(queries.thread) ? queries.thread.value : undefined

  return !isRemote(model) &&
    !model.composing &&
    thread?.id === id &&
    hostsTerminals(queries.workspace, thread)
    ? id
    : undefined
}

export const terminalSubscriptions = (scope: AppScope) => {
  const { model } = scope
  const id = terminalHost(scope)

  if (id === undefined || coversThread(model) || model.settings !== null) {
    return []
  }

  return [
    Subscription.make('terminal-shortcut', [id], ([thread]) =>
      Stream.suspend(() =>
        typeof document === 'undefined'
          ? Stream.empty
          : Stream.fromEventListener<KeyboardEvent>(document, 'keydown'),
      ).pipe(
        Stream.filter((event) => {
          const matches = isTerminalShortcut(event) && !event.repeat

          if (matches) {
            event.preventDefault()
          }

          return matches
        }),
        Stream.map(() => AppMessage.ToggledTerminals({ id: thread })),
      ),
    ),
    showsTerminals(model.workerPanel) &&
      Subscription.make('terminals', [id, model.terminals.attempt], ([thread]) =>
        Stream.unwrap(Effect.map(TerminalWatch, (watch) => watch.list(thread))).pipe(
          Stream.map((terminals) =>
            AppMessage.ReceivedTerminals({ id: thread, terminals, failed: false }),
          ),
          Stream.catch(() =>
            Stream.make(AppMessage.ReceivedTerminals({ id: thread, terminals: [], failed: true })),
          ),
        ),
      ),
  ]
}

const openTerminal = (id: ThreadId, onlyFirst?: true) =>
  OpenTerminal.make({ id, ...(onlyFirst && { onlyFirst }) }).pipe(
    Command.match({
      onSuccess: (terminal) => AppMessage.SucceededOpenTerminal({ id, terminal }),
      onFailure: ({ reason }) => AppMessage.FailedOpenTerminal({ id, reason }),
    }),
  )

const settled = (id: ThreadId) => ({
  onSuccess: () => Component.noop,
  onFailure: ({ reason }: WorkspaceError) => AppMessage.FailedTerminal({ id, reason }),
})

const opening = (panel: TerminalPanel): TerminalPanel => ({
  ...panel,
  opening: 'Select',
  error: null,
})

const openedPanel = (model: AppModel, id: ThreadId) => {
  const terminals = terminalPanelFor(model.terminals, id)

  return {
    workerPanel: { ...model.workerPanel, tray: null, open: true, view: 'Terminal' as const },
    terminals: { ...terminals, terminals: null, failed: false, error: null, closing: null },
  }
}

const received = AppDef.update('ReceivedTerminals', ($, { id, terminals, failed }) => {
  const { model } = $

  if (selectedId($.queries.workspace, model, $.props.selected) !== id) {
    return model
  }

  const panel = terminalPanelFor(model.terminals, id)

  if (failed) {
    return $.evolve({ terminals: { ...panel, failed } })
  }

  const next = withTerminals(panel, terminals)

  if (terminals.length > 0 || panel.opening !== null) {
    return $.evolve({ terminals: next })
  }

  if (panel.terminals === null) {
    return $.evolve({ terminals: opening(next) }).run(openTerminal(id, true))
  }

  return panel.terminals.length > 0 && showsTerminals(model.workerPanel)
    ? $.evolve({ terminals: next, workerPanel: openedOverview })
    : $.evolve({ terminals: next })
})

const requestedClose = AppDef.update('RequestedTerminalClose', ($, { terminal }) => {
  const { thread, terminals } = $.model.terminals
  const found = terminals?.find(({ id }) => id === terminal)

  if (thread === null || found === undefined) {
    return $.model
  }

  return found.status === 'Running'
    ? $.evolve({ terminals: (panel) => ({ ...panel, closing: terminal }) })
    : $.run(CloseTerminal.make({ id: thread, terminal }).pipe(Command.match(settled(thread))))
})

export const terminalUpdates = {
  OpenedTerminals: AppDef.update('OpenedTerminals', ($, { id }) =>
    showsTerminals($.model.workerPanel) ? $.model : $.evolve(openedPanel($.model, id)),
  ),
  ToggledTerminals: AppDef.update('ToggledTerminals', ($, { id }) =>
    showsTerminals($.model.workerPanel)
      ? $.evolve({ workerPanel: closedPanel, palette: null })
      : $.evolve({ ...openedPanel($.model, id), palette: null }),
  ),
  ReceivedTerminals: received,
  RetriedTerminals: AppDef.update('RetriedTerminals', ($) =>
    $.evolve({
      terminals: (panel) => ({ ...panel, failed: false, attempt: panel.attempt + 1 }),
    }),
  ),
  RequestedTerminal: AppDef.update('RequestedTerminal', ($, { id }) =>
    $.model.terminals.opening !== null || $.model.terminals.thread !== id
      ? $.model
      : $.evolve({ terminals: opening }).run(openTerminal(id)),
  ),
  SucceededOpenTerminal: AppDef.update('SucceededOpenTerminal', ($, { id, terminal }) =>
    $.model.terminals.thread === id
      ? $.evolve({ terminals: (panel) => withOpened(panel, terminal) })
      : $.model,
  ),
  FailedOpenTerminal: AppDef.update('FailedOpenTerminal', ($, { id, reason }) =>
    $.model.terminals.thread === id
      ? $.evolve({ terminals: (panel) => ({ ...panel, opening: null, error: reason }) })
      : $.model,
  ),
  FailedTerminal: AppDef.update('FailedTerminal', ($, { id, reason }) =>
    $.model.terminals.thread === id
      ? $.evolve({ terminals: (panel) => ({ ...panel, error: reason }) })
      : $.model,
  ),
  PickedTerminal: AppDef.update('PickedTerminal', ($, { terminal }) =>
    $.evolve({ terminals: (panel) => withPicked(panel, terminal) }),
  ),
  RequestedTerminalClose: requestedClose,
  DismissedTerminalClose: AppDef.update('DismissedTerminalClose', ($) =>
    $.evolve({ terminals: (panel) => ({ ...panel, closing: null }) }),
  ),
  ConfirmedTerminalClose: AppDef.update('ConfirmedTerminalClose', ($) => {
    const { thread, closing } = $.model.terminals

    return thread === null || closing === null
      ? $.model
      : $.evolve({ terminals: (panel) => ({ ...panel, closing: null, error: null }) }).run(
          CloseTerminal.make({ id: thread, terminal: closing }).pipe(
            Command.match(settled(thread)),
          ),
        )
  }),
  RequestedTerminalRestart: AppDef.update('RequestedTerminalRestart', ($, { terminal }) => {
    const { thread } = $.model.terminals

    return thread === null
      ? $.model
      : $.evolve({ terminals: (panel) => ({ ...panel, error: null }) }).run(
          RestartTerminal.make({ id: thread, terminal }).pipe(Command.match(settled(thread))),
        )
  }),
}

const terminalActions = (id: ThreadId): TerminalActions<typeof AppMessage.Type> => ({
  opened: AppMessage.OpenedTerminals({ id }),
  created: AppMessage.RequestedTerminal({ id }),
  retried: AppMessage.RetriedTerminals(),
  picked: (terminal: TerminalId) => AppMessage.PickedTerminal({ terminal }),
  closed: (terminal: TerminalId) => AppMessage.RequestedTerminalClose({ terminal }),
  restarted: (terminal: TerminalId) => AppMessage.RequestedTerminalRestart({ terminal }),
  dismissed: AppMessage.DismissedTerminalClose(),
  confirmed: AppMessage.ConfirmedTerminalClose(),
})

export const terminalTab = (
  h: H,
  workspace: WorkspaceResult,
  thread: ThreadDetail,
  model: AppModel,
):
  | TerminalTab<typeof AppMessage.Type, TerminalInput | TerminalWatch | WorkspaceClient>
  | undefined => {
  if (isRemote(model) || !hostsTerminals(workspace, thread)) {
    return undefined
  }

  const { terminals, preferences } = model

  const actions = terminalActions(thread.id)
  const panel = terminalPanelFor(terminals, thread.id)

  return {
    opened: actions.opened,
    body: () => [
      terminalsView(h, thread.id, panel, preferences.terminal, actions),
      terminalCloseDialog(h, panel, actions),
    ],
  }
}
