import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import type { IconName } from '#components/Icon'

import { threadCommandContext, threadCommands } from './app-commands.ts'
import { focusedChat } from './app-escape.ts'
import { listedThread, liveSidebar, selectedId } from './app-queries.ts'
import { openThread } from './app-sheet.ts'
import type { AppScope, WorkspaceResult } from './app-sheet.ts'
import { sideHost } from './app-side-chats.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { terminalHost } from './app-terminals.ts'
import { shownThreadId } from './app-thread-navigation.ts'
import type { PaletteEntry, PaletteKey } from './workspace/command-palette.ts'
import { memberRoom } from './workspace/components/RoomOpener.ts'
import { commandMessage } from './workspace/composer-commands.ts'
import { coversThread } from './workspace/inbox.ts'
import { lifecycleBlock, lifecycleHold } from './workspace/lifecycle-actions.ts'
import type { LifecycleAction } from './workspace/lifecycle-actions.ts'
import { foldedText } from './workspace/palette-ranking.ts'
import { selectableThread } from './workspace/sidebar-selection.ts'
import type { ThreadAction } from './workspace/thread-organization.ts'
import { archiveState, hasParent } from './workspace/thread-summary.ts'
import { coversCoordinator, showsTerminals } from './workspace/worker-panel.ts'
import { connectedWorkspace } from './workspace/workspace-connection.ts'

type Message = typeof AppMessage.Type

type CommandContext = {
  readonly scope: AppScope
  readonly model: AppModel
  readonly workspace: WorkspaceResult
  readonly live: boolean
  readonly thread: ThreadSummary | undefined
  readonly detail: ThreadDetail | undefined
}

type ThreadContext = CommandContext & { readonly thread: ThreadSummary }

type PaletteCommand = {
  readonly label: string
  readonly icon: IconName
  readonly shortcut?: ReadonlyArray<PaletteKey>
  readonly danger?: boolean
  readonly reveals?: 'Sidebar' | 'Thread'
  readonly run: (context: CommandContext) => Message | undefined
}

export const shownThread = ({ model, props, queries: { workspace, thread } }: AppScope) => {
  if (!AsyncResult.isSuccess(workspace) || coversThread(model)) {
    return undefined
  }

  const id = shownThreadId(workspace, model, props.selected)

  return liveSidebar(workspace.value, thread, id, model.threadChanges).threads.find(
    (row) => row.id === id && !row.starting && !hasParent(row),
  )
}

const commandContext = (scope: AppScope): CommandContext => {
  const { model, props, queries } = scope
  const { workspace } = queries
  const thread = shownThread(scope)

  return {
    scope,
    model: { ...model, selected: selectedId(workspace, model, props.selected) ?? null },
    workspace,
    live: AsyncResult.isSuccess(workspace) && !workspace.value.preview,
    thread,
    detail:
      thread === undefined || queries.thread.waiting
        ? undefined
        : openThread(queries.thread, thread.id),
  }
}

const onThread =
  (run: (context: ThreadContext) => Message | undefined) => (context: CommandContext) =>
    context.live && context.thread !== undefined
      ? run({ ...context, thread: context.thread })
      : undefined

const stopRun = onThread(({ scope }) => {
  const { state, thread } = focusedChat(scope)

  return thread && commandMessage(threadCommands, threadCommandContext(thread, state), 'stop')
})

const lifecycleCommand = (action: LifecycleAction) =>
  onThread(({ thread, model, workspace }) =>
    selectableThread(thread) &&
    lifecycleBlock[action](thread) === null &&
    lifecycleHold(workspace, model, [thread.id]) === null
      ? AppMessage.RequestedLifecycle({ ids: [thread.id], action })
      : undefined,
  )

const threadAction = (
  action: ThreadAction,
  applies: (context: ThreadContext) => boolean = () => true,
) =>
  onThread((context) =>
    applies(context) ? AppMessage.PickedThreadAction({ id: context.thread.id, action }) : undefined,
  )

const archiveStatus = ({ thread, model }: ThreadContext) =>
  archiveState(thread, model.archives[thread.id])

const pinnable = (context: ThreadContext, pinned: boolean) =>
  !archiveStatus(context).archived && (context.thread.pinnedAt !== undefined) === pinned

const copyLocation = (action: 'CopyPath' | 'CopyBranch') =>
  onThread(({ thread, model }) => {
    const { id } = thread
    const loaded = model.palette?.location

    if (loaded?.id !== id || (action === 'CopyBranch' && loaded.place.branch === null)) {
      return undefined
    }

    return AppMessage.PickedThreadAction({ id, action, location: loaded.place })
  })

const roomCommand = ({
  model,
  workspace,
  thread,
}: CommandContext): ReadonlyArray<PaletteCommand> => {
  if (!AsyncResult.isSuccess(workspace)) {
    return []
  }

  const entry = memberRoom(workspace.value.rooms, thread, model)

  return entry && (entry.on || !workspace.value.preview)
    ? [
        {
          label: entry.label,
          icon: 'thought',
          run: () => AppMessage.OpenedRoom({ ...entry.target, from: 'Thread' }),
        },
      ]
    : []
}

const commands: ReadonlyArray<PaletteCommand> = [
  {
    label: 'New chat',
    icon: 'newChat',
    shortcut: ['Command', 'N'],
    run: ({ live }) => (live ? AppMessage.StartedChat({}) : undefined),
  },
  { label: 'Stop run', icon: 'stop', run: stopRun },
  {
    label: 'Compact context',
    icon: 'compact',
    run: onThread(({ scope, model: { archives } }) => {
      const { state, thread } = focusedChat(scope)

      return (
        thread &&
        commandMessage(
          threadCommands,
          threadCommandContext(
            thread,
            { ...state, archives },
            listedThread(scope.queries.workspace, thread.id),
            connectedWorkspace(scope.queries.workspace) !== undefined,
          ),
          'compact',
        )
      )
    }),
  },
  {
    label: 'New side chat',
    icon: 'thought',
    run: onThread(({ scope, thread }) =>
      scope.model.sideChats.opening === null && sideHost(scope, thread.id)
        ? AppMessage.RequestedSideChat({ parent: thread.id })
        : undefined,
    ),
  },
  {
    label: 'Choose model',
    icon: 'sliders',
    run: onThread(({ detail, model }) =>
      detail &&
      detail.pendingQuestion === undefined &&
      !coversCoordinator(model.workerPanel, model.overlaidPanel)
        ? commandMessage(threadCommands, threadCommandContext(detail, model), 'model')
        : undefined,
    ),
  },
  { label: 'Complete thread', icon: 'circleCheck', run: lifecycleCommand('Complete') },
  { label: 'Reopen thread', icon: 'retry', run: lifecycleCommand('Reopen') },
  {
    label: 'Pin thread',
    icon: 'pin',
    run: threadAction('Pin', (context) => pinnable(context, false)),
  },
  {
    label: 'Unpin thread',
    icon: 'pin',
    run: threadAction('Unpin', (context) => pinnable(context, true)),
  },
  { label: 'Rename thread', icon: 'pen', reveals: 'Thread', run: threadAction('Rename') },
  {
    label: 'Archive thread',
    icon: 'archive',
    run: onThread((context) => {
      const { archived, archiveDisabled } = archiveStatus(context)

      return archived || archiveDisabled
        ? undefined
        : AppMessage.RequestedArchive({ id: context.thread.id })
    }),
  },
  {
    label: 'Unarchive thread',
    icon: 'unarchive',
    run: onThread((context) => {
      const { archived, busy } = archiveStatus(context)

      return archived && !busy
        ? AppMessage.RequestedUnarchive({ id: context.thread.id })
        : undefined
    }),
  },
  { label: 'Copy thread reference', icon: 'copy', run: threadAction('CopyReference') },
  { label: 'Copy path', icon: 'folder', run: copyLocation('CopyPath') },
  { label: 'Copy branch name', icon: 'branch', run: copyLocation('CopyBranch') },
  {
    label: 'Open terminal',
    icon: 'terminal',
    shortcut: ['Control', '`'],
    run: onThread(({ scope, thread, model }) =>
      terminalHost(scope) === thread.id && !showsTerminals(model.workerPanel)
        ? AppMessage.OpenedTerminals({ id: thread.id })
        : undefined,
    ),
  },
  {
    label: 'Toggle environment panel',
    icon: 'panelRight',
    run: ({ detail, model }) => {
      if (detail === undefined) {
        return undefined
      }

      return model.workerPanel.open
        ? AppMessage.ClosedWorkerPanel()
        : AppMessage.OpenedWorkerOverview()
    },
  },
  {
    label: 'Toggle sidebar',
    icon: 'panel',
    shortcut: ['Command', 'B'],
    run: ({ model }) =>
      model.overlaidSidebar ? AppMessage.ToggledSidebar() : AppMessage.ToggledRail(),
  },
  {
    label: 'Inbox',
    icon: 'inbox',
    run: ({ model }) =>
      model.inboxOpen && model.settings === null ? undefined : AppMessage.OpenedInbox(),
  },
  {
    label: 'Archived threads',
    icon: 'archive',
    reveals: 'Sidebar',
    run: () => AppMessage.SwitchedView({ view: 'Archived' }),
  },
  {
    label: 'Delete thread',
    icon: 'trash',
    danger: true,
    run: onThread((context) =>
      archiveStatus(context).busy
        ? undefined
        : AppMessage.RequestedDelete({ id: context.thread.id }),
    ),
  },
]

export const commandEntries = (scope: AppScope): ReadonlyArray<PaletteEntry<Message>> => {
  const context = commandContext(scope)
  const target = focusedChat(scope).state.selected

  return [...commands, ...roomCommand(context)].flatMap(({ label, run, ...look }) => {
    const message = run(context)

    return message === undefined
      ? []
      : [
          {
            ...look,
            key: `command:${label}:${target}`,
            title: label,
            text: foldedText(label),
            message,
          },
        ]
  })
}
