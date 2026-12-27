import { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Command, Component } from 'effect/ui'
import { HtmlScene } from 'effect/ui/html/testing'

import { AppNoDeps, RailWidth } from './App.ts'
import type { Preferences } from './settings/preferences.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import type { FieldChange } from './workspace/components/ChipEditor.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import { emptyMessage } from './workspace/message-draft.ts'

export const threadScene =
  (workspace: Workspace, preferences?: Preferences) => (detail: ThreadDetail) =>
    HtmlScene.start(AppNoDeps, {
      selected: detail.id,
      ...(preferences !== undefined && { initialPreferences: preferences }),
    })
      .mounted(RailWidth)
      .loaded('workspace', workspace)
      .loaded('thread', detail)
      .mounted(FollowLatestTurn)
      .mounted(InsetTimeline)

export const sent = (view: ReturnType<ReturnType<typeof threadScene>>) =>
  Schema.decodeUnknownSync(SubmitThreadInput)(view.pending.at(-1)?.command.args)

export const issued = <A, E, R>(command: Command.Unmatched<A, E, R, 'Effect'>) =>
  command.pipe(Command.match({ onSuccess: () => Component.noop, onFailure: () => Component.noop }))

export const threadDetail = (thread: ThreadSummary): ThreadDetail => ({
  ...thread,
  sequence: 0,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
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
  threads: [
    {
      id: thread.id,
      project: thread.project,
      projectName: thread.projectName,
      title: thread.title,
      provider: thread.provider,
      status: thread.status,
      lastActivityAt: thread.lastActivityAt,
    },
  ],
  preview: false,
})
