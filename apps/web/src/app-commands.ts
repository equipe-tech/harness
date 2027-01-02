import type {
  ThreadDetail,
  ThreadSummary,
  Workspace,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import type { ChipLabel } from './workspace/chip-text.ts'
import { modelEditable } from './workspace/components/Composer.ts'
import { openDrawer } from './workspace/components/ComposerDrawer.ts'
import { idleArchiveChange } from './workspace/components/ThreadArchive.ts'
import type { ArchiveChange } from './workspace/components/ThreadArchive.ts'
import { commandRows } from './workspace/composer-commands.ts'
import type { ComposerCommand } from './workspace/composer-commands.ts'
import { closedTrigger } from './workspace/composer-trigger.ts'
import type { FileSearch } from './workspace/file-mentions.ts'
import { leavingThreads } from './workspace/leaving-threads.ts'
import type { ChipTarget } from './workspace/message-draft.ts'
import { idleStop, stopBlocksRun } from './workspace/run-stop-state.ts'
import type { Stop } from './workspace/run-stop-state.ts'
import { hostsSideChats, sideChatsOf } from './workspace/side-chats.ts'
import { skillDrawer, slashDrawer } from './workspace/skill-mentions.ts'
import type { SkillList } from './workspace/skill-mentions.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'
import { forkPending, hostsForks, latestForkTarget } from './workspace/thread-forks.ts'
import { isArchived } from './workspace/thread-summary.ts'
import { mentionDrawer } from './workspace/worker-mentions.ts'
import type { NamedSources } from './workspace/worker-mentions.ts'
import { workersOf } from './workspace/worker-panel.ts'

type ThreadCommandContext = {
  readonly thread: ThreadDetail
  readonly stop: typeof Stop.Type
  readonly archive: ArchiveChange
  readonly archived: boolean
  readonly asks: boolean
  readonly forks: boolean
}

export type ThreadCommandMessage = Extract<
  typeof AppMessage.Type,
  {
    readonly _tag:
      | 'ChangedModelMenu'
      | 'RequestedStop'
      | 'RequestedArchive'
      | 'StartedChat'
      | 'RequestedSideChat'
      | 'RequestedFork'
  }
>

const askBeside = ({ asks, thread }: ThreadCommandContext) =>
  asks ? AppMessage.RequestedSideChat({ parent: thread.id }) : undefined

const forkLatest = ({ forks, thread }: ThreadCommandContext) => {
  const target = forks ? latestForkTarget(thread) : undefined

  return target && AppMessage.RequestedFork({ thread: thread.id, ...target })
}

export const threadCommands: ReadonlyArray<
  ComposerCommand<ThreadCommandContext, ThreadCommandMessage>
> = [
  {
    name: 'model',
    description: 'Switch the model of this thread',
    run: ({ thread }) =>
      modelEditable(thread)
        ? AppMessage.ChangedModelMenu({ id: thread.id, open: true })
        : undefined,
  },
  {
    name: 'stop',
    description: 'Stop the current run',
    run: ({ thread: { id, runId }, stop }) =>
      runId === undefined || stopBlocksRun(stop, runId)
        ? undefined
        : AppMessage.RequestedStop({ id, runId }),
  },
  {
    name: 'archive',
    description: 'Archive this thread',
    run: ({ thread, archive, archived }) =>
      thread.runId === undefined &&
      !archived &&
      thread.coordinator === undefined &&
      !archive.sending
        ? AppMessage.RequestedArchive({ id: thread.id })
        : undefined,
  },
  {
    name: 'new',
    description: 'Start a new chat in this project',
    run: ({ thread }) => AppMessage.StartedChat({ project: thread.project }),
  },
  { name: 'btw', description: 'Ask in a side chat', run: askBeside },
  { name: 'side', description: 'Ask in a side chat', run: askBeside },
  { name: 'fork', description: 'Fork from the last response', run: forkLatest },
]

const leadsMessage = (draft: ThreadDraft | undefined) =>
  draft?.trigger._tag === 'Open' && draft.trigger.start === 0

export const threadCommandContext = (
  thread: ThreadDetail,
  model: Pick<AppModel, 'stops' | 'archives' | 'drafts' | 'forks'>,
  summary: ThreadSummary = thread,
  connected = false,
): ThreadCommandContext => ({
  thread,
  stop: model.stops[thread.id] ?? idleStop,
  archive: model.archives[thread.id] ?? idleArchiveChange,
  archived: isArchived(summary, model.archives[thread.id]),
  asks:
    connected &&
    hostsSideChats(summary, model.archives[thread.id]) &&
    leadsMessage(model.drafts[thread.id]),
  forks:
    connected &&
    hostsForks(summary, model.archives[thread.id]) &&
    !forkPending(model.forks[thread.id]),
})

export type MentionSources = { readonly files: FileSearch; readonly skills: SkillList }

export type Mentionable = MentionSources & NamedSources

export const namedSources = (
  workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError>,
  detail: ThreadDetail,
  state: Pick<AppModel, 'threadChanges' | 'archives' | 'sidebarNow' | 'drafts'>,
): NamedSources => {
  const now = state.sidebarNow

  if (!AsyncResult.isSuccess(workspace)) {
    return { workers: [], scope: undefined, now }
  }

  const { threads } = workspace.value
  const { project, id: from } = detail

  return {
    workers: workersOf(workspace.value, detail),
    sideChats: sideChatsOf(workspace.value, state.drafts, state.threadChanges, detail.id).flatMap(
      ({ summary }) => (summary === undefined ? [] : [summary]),
    ),
    scope: { threads, project, from, leaving: leavingThreads(state) },
    now,
  }
}

export const threadDrawer = (
  draft: ThreadDraft,
  context: ThreadCommandContext,
  { files, skills, ...named }: Mentionable,
  skillsInSlashMenu: boolean,
) => {
  const { id } = context.thread
  const picked = (chip: ChipLabel<ChipTarget>) => AppMessage.PickedMention({ id, ...chip })

  return openDrawer<typeof AppMessage.Type>(
    draft.sending ? closedTrigger : draft.trigger,
    {
      '/': (query) =>
        slashDrawer<typeof AppMessage.Type>(
          commandRows(threadCommands, context, query, (name) =>
            AppMessage.RanCommand({ id, name }),
          ),
          skills,
          skillsInSlashMenu,
          query,
          picked,
        ),
      '@': (query) => mentionDrawer(files, named, query, picked),
      $: (query) => skillDrawer(skills, query, picked),
    },
    (trigger) => ({
      clicked: (choice) => ({ ...choice, clicked: true }),
      highlighted: (row) => AppMessage.HighlightedDrawerRow({ id, row, trigger }),
      closed: AppMessage.ClosedDrawer({ id, trigger }),
    }),
  )
}
