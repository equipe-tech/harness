import type { ThreadId } from '@harness/contracts/ids'
import { Record, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Subscription } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { listedThread, triageQueue } from './app-queries.ts'
import type { ThreadResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { pickedInboxThread, pickedThread, shownThreadId } from './app-thread-navigation.ts'
import { coversThread } from './workspace/inbox.ts'
import { attentionTarget } from './workspace/sidebar-order.ts'
import { hasParent } from './workspace/thread-summary.ts'
import { closedPanel, parentOwned } from './workspace/worker-panel.ts'

const openedInbox = ({ listView }: AppModel) => ({
  arrival: null,
  inboxOpen: true,
  keptResult: null,
  pendingAnswer: null,
  lifecycleBatch: (batch: AppModel['lifecycleBatch']) => batch && { ...batch, advance: null },
  archiveRecovery: null,
  view: listView,
  selection: null,
  hoveredThread: null,
  panelOpen: false,
  threadOptions: false,
  modelMenu: null,
  settings: null,
  workerPanel: closedPanel,
})

type Update = Parameters<typeof pickedThread>[0]

export const triagedThread = ({ queries, model, props }: Update) =>
  model.view === 'Inbox' && !coversThread(model)
    ? shownThreadId(queries.workspace, model, props.selected)
    : null

export const nextTriaged = ($: Update, id: ThreadId) =>
  attentionTarget(triageQueue($), id, 'Next') ?? null

export const advancedTriage = ($: Update, id: ThreadId, next: ThreadId | null) => {
  const queue = triageQueue($).filter((thread) => thread.id !== id)
  const target = queue.find((thread) => thread.id === next) ?? queue[0]

  return target
    ? $.combine(
        ($) => pickedThread($, AppMessage.PickedThread({ id: target.id })),
        ($) =>
          $.evolve({
            arrival: target.status === 'Waiting' ? 'Question' : 'Heading',
            workerPanel: parentOwned,
          }),
      )
    : $.evolve({ ...openedInbox($.model), arrival: 'Heading' })
}

const editedAnswer = AppDef.update('EditedAnswer', ($, { id, toolCallId, draft }) =>
  $.evolve({
    answerDrafts: (current) => ({
      ...Record.filter(
        current,
        (_, thread) => listedThread($.queries.workspace, thread)?.status === 'Waiting',
      ),
      [id]: { toolCallId, draft },
    }),
  }),
)

const submitted = AppDef.update('SubmittedAnswer', ($, { id, toolCallId, inputId }) => {
  const thread = listedThread($.queries.workspace, id)
  const alert = thread?.alert

  return $.evolve({
    ...(thread?.status === 'Waiting' &&
      alert?.kind === 'Waiting' &&
      !hasParent(thread) && {
        rooms: {
          ...$.model.rooms,
          threadAnswer: { thread: id, sequence: alert.sequence, toolCallId },
        },
      }),
    ...(triagedThread($) === id && {
      pendingAnswer: {
        id,
        toolCallId,
        inputId,
        next: nextTriaged($, id),
        navigation: $.model.manualNavigation,
      },
    }),
  })
})

const answeredDraft = AppDef.update('SettledAnswer', ($, { id, toolCallId, accepted }) =>
  accepted && $.model.answerDrafts[id]?.toolCallId === toolCallId
    ? $.evolve({ answerDrafts: (current) => Record.remove(current, id) })
    : $.model,
)

const settled = AppDef.update('SettledAnswer', ($, { id, toolCallId, accepted }) => {
  const pending = $.model.pendingAnswer

  if (pending?.id !== id || pending.toolCallId !== toolCallId) {
    return $.model
  }

  if (!accepted || pending.navigation !== $.model.manualNavigation || triagedThread($) !== id) {
    return $.evolve({ pendingAnswer: null })
  }

  return advancedTriage($, id, pending.next)
})

const releasedAnswer = AppDef.update('SettledAnswer', ($, { id, toolCallId, accepted }) => {
  const { rooms } = $.model

  if (
    accepted ||
    rooms.threadAnswer?.thread !== id ||
    rooms.threadAnswer.toolCallId !== toolCallId
  ) {
    return $.model
  }

  return $.evolve({ rooms: { ...rooms, threadAnswer: null } })
})

export const inboxUpdates = {
  OpenedInbox: AppDef.update('OpenedInbox', ($) => $.evolve(openedInbox($.model))),
  ClosedInbox: AppDef.update('ClosedInbox', ($) => $.evolve({ inboxOpen: false, arrival: null })),
  PickedInboxThread: pickedInboxThread,
  SubmittedAnswer: submitted,
  EditedAnswer: editedAnswer,
  SettledAnswer: AppDef.update('SettledAnswer', ($, message) =>
    $.combine(
      ($) => releasedAnswer($, message),
      ($) => answeredDraft($, message),
      ($) => settled($, message),
    ),
  ),
}

export const answeredSubscription = ({ pendingAnswer }: AppModel, thread: ThreadResult) => {
  if (
    pendingAnswer === null ||
    !AsyncResult.isSuccess(thread) ||
    thread.waiting ||
    thread.value.id !== pendingAnswer.id ||
    !thread.value.timeline.some(
      (entry) => entry._tag === 'Answer' && entry.inputId === pendingAnswer.inputId,
    )
  ) {
    return false
  }

  const { id, toolCallId } = pendingAnswer

  return Subscription.make(
    `answered-${toolCallId}`,
    Stream.make(AppMessage.SettledAnswer({ id, toolCallId, accepted: true })),
  )
}

export const expiredPreview = ({ workerPanel: { preview } }: AppModel, thread: ThreadResult) =>
  preview !== null &&
  AsyncResult.isSuccess(thread) &&
  !thread.waiting &&
  !thread.value.incomplete &&
  thread.value.pendingQuestion?.toolCallId !== preview.toolCallId &&
  Subscription.make(
    `expired-preview-${preview.toolCallId}`,
    Stream.make(AppMessage.ClosedPreview()),
  )
