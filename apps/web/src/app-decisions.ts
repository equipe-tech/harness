import type { ProjectDecisions } from '@harness/contracts/project-decisions'
import { threadInputLength } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import type { View } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'

import { activeComposer } from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import { listedThread } from './app-queries.ts'
import { savedDraftUpdates } from './app-saved-drafts.ts'
import { openThread } from './app-sheet.ts'
import type { H, ThreadResult, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { ThreadDecisions } from './workspace/components/ThreadDecisions.ts'
import { coversThread } from './workspace/inbox.ts'
import { blankDraft } from './workspace/thread-draft.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'
import { isArchived, isWorker } from './workspace/thread-summary.ts'
import { isReconnecting } from './workspace/workspace-connection.ts'

const referenceRoom = (thread: ThreadDetail, draft: ThreadDraft) => {
  if (
    thread.pendingQuestion ||
    draft.sending ||
    draft.outbox !== null ||
    draft.awaitingEcho?.retry
  ) {
    return null
  }

  const { text } = draft.message

  return Math.max(0, threadInputLength - text.length - (text ? 2 : 0))
}

const shownThread = (workspace: WorkspaceResult, thread: ThreadResult, state: AppModel) => {
  if (
    !AsyncResult.isSuccess(workspace) ||
    workspace.value.preview ||
    state.composing ||
    coversThread(state)
  ) {
    return
  }

  return openThread(thread, state.selected)
}

const connected = (workspace: WorkspaceResult, thread: ThreadResult) =>
  !isReconnecting(workspace) && !workspace.waiting && !thread.waiting

const eligible = (data: ThreadDetail, workspace: WorkspaceResult, state: AppModel) => {
  const listed = listedThread(workspace, data.id)

  return (
    listed?.project === data.project &&
    !isArchived(data) &&
    !isWorker(data) &&
    !isArchived(listed, state.archives[data.id]) &&
    !isWorker(listed)
  )
}

const decisionProps = (workspace: WorkspaceResult, thread: ThreadResult, state: AppModel) => {
  const data = shownThread(workspace, thread, state)

  if (!data || data.starting || data.incomplete || !eligible(data, workspace, state)) {
    return { scope: null, live: false, room: null }
  }

  const live = connected(workspace, thread)

  return {
    scope: { thread: data.id, project: data.project },
    live,
    room: live ? referenceRoom(data, state.drafts[data.id] ?? blankDraft) : null,
  }
}

export const threadDecisions = <R>(
  h: H,
  workspace: WorkspaceResult,
  thread: ThreadResult,
  state: AppModel,
  view: (decisions: ProjectDecisions | null) => View.Content<typeof AppMessage.Type, R>,
) =>
  ThreadDecisions<typeof AppMessage.Type, R>(h, {
    key: 'thread-decisions',
    props: decisionProps(workspace, thread, state),
    onEmit: {
      RequestedReference: ({ thread: id, project, text }) =>
        AppMessage.RequestedDecisionReference({ thread: id, project, text }),
      RequestedSource: ({ id, from }) => AppMessage.PickedThread({ id, from }),
    },
    view: ({ decisions }) => view(decisions),
  })

export const requestedDecisionReference = AppDef.update(
  'RequestedDecisionReference',
  ($, { thread: id, project, text }) => {
    const { scope, room } = decisionProps($.queries.workspace, $.queries.thread, {
      ...$.model,
      selected: id,
    })

    if (
      !activeComposer($, id) ||
      scope?.project !== project ||
      room === null ||
      text.length > room
    ) {
      return $.model
    }

    const { message } = $.model.drafts[id] ?? blankDraft
    const appended = message.text ? `${message.text}\n\n${text}` : text

    const edit = AppMessage.EditedDraft({
      id,
      message: { ...message, text: appended },
      caret: null,
      rejected: [],
    })

    return $.combine(
      ($) => savedDraftUpdates.EditedDraft($, edit),
      ($) => $.run(HtmlCommand.waitForPaint(() => AppMessage.RequestedComposerFocus({ id }))),
    )
  },
)
