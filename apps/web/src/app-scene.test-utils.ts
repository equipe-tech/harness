import { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Command, Component } from 'effect/ui'
import { HtmlScene } from 'effect/ui/html/testing'

import { AppMessage } from './app-state.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import type { Preferences } from './settings/preferences.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import type { FieldChange } from './workspace/components/ChipEditor.ts'
import { FitComposerContext } from './workspace/components/ComposerContext.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import { sidebarDrag } from './workspace/components/SidebarDrag.ts'
import { emptyMessage } from './workspace/message-draft.ts'
import { sidebarLists } from './workspace/sidebar-order.ts'
import { selectableThread } from './workspace/sidebar-selection.ts'
import { isLifecycleHidden } from './workspace/thread-summary.ts'

const hasDraggableThreads = ({ preview, threads }: Workspace) => {
  const projects = Map.groupBy(
    threads.filter((row) => selectableThread(row) && !isLifecycleHidden(row)),
    ({ project }) => project,
  )

  return (
    !preview && projects.values().some((rows) => rows.length > 1 || rows.some(({ group }) => group))
  )
}

export const threadScene =
  (workspace: Workspace, preferences?: Preferences) => (detail: ThreadDetail) => {
    const loaded = HtmlScene.start(AppNoDeps, {
      selected: detail.id,
      ...(preferences !== undefined && { initialPreferences: preferences }),
    })
      .mounted(RailWidth)
      .loaded('workspace', workspace)
      .mounted(FitComposerContext)
      .loaded('thread', detail)
      .mounted(FollowLatestTurn)
      .mounted(InsetTimeline)

    const view = detail.pendingQuestion === undefined ? loaded : loaded.mounted(FitComposerContext)

    return hasDraggableThreads(workspace)
      ? view.expectMount(
          sidebarDrag(sidebarLists(workspace, {}).live, null, AppMessage.DroppedThreads),
        )
      : view
  }

export const sent = (view: ReturnType<ReturnType<typeof threadScene>>) =>
  Schema.decodeUnknownSync(SubmitThreadInput)(view.pending.at(-1)?.command.args)

export const issued = <A, E, R>(command: Command.Unmatched<A, E, R, 'Effect'>) =>
  command.pipe(Command.match({ onSuccess: () => Component.noop, onFailure: () => Component.noop }))

export const threadSummary = (
  changes: Pick<ThreadSummary, 'id'> & Partial<ThreadSummary>,
): ThreadSummary => ({
  project: '/work/harness',
  projectName: 'harness',
  title: 'Thread',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
  ...changes,
})

export const threadDetail = (thread: ThreadSummary): ThreadDetail => ({
  ...thread,
  sequence: 0,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
})

export const userMessage = (sequence: number, text: string) =>
  ({ _tag: 'Message', sequence, role: 'User', text, sentAt: null }) as const

export const typed = (text: string): FieldChange => ({
  _tag: 'Edited',
  message: { text, mentions: [] },
  caret: null,
})

export const edited = (text: string): FieldChange => ({
  _tag: 'Edited',
  message: { text, mentions: [] },
  caret: { start: text.length, end: text.length },
})

export const blankEditor = ChipEditor({
  value: emptyMessage,
  readOnly: false,
  acceptsImages: false,
  autofocus: true,
})

export const workspaceOf = (thread: ThreadSummary): Workspace => ({
  threads: [thread],
  preview: false,
})
