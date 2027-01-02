import { ThreadId } from '@harness/contracts/ids'
import type { SubmitThreadInput, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Function, Record, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Subscription } from 'effect/ui'

import { canShow, channelFor, viewedPlace } from './app-attention.ts'
import { AppDef, AppEvents } from './app-definition.ts'
import { activeOutbox } from './app-draft-outbox.ts'
import type { AppScope } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { AnnounceSend } from './settings/announce-send.ts'
import { unchangedDraft } from './workspace/draft-submission.ts'
import { isTrusted, localId, ownEnvironment, trustsEnvironment } from './workspace/environments.ts'
import { confirmsStart, pendingStarts } from './workspace/new-chat-start.ts'
import { failedState, sendKey } from './workspace/send-issue.ts'
import type { SendIssue } from './workspace/send-issue.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'
import { isSideChat } from './workspace/thread-summary.ts'

type Candidate = {
  readonly id: ThreadId
  readonly draft: ThreadDraft
  readonly input: SubmitThreadInput
}

const unsettledReplies = Function.memoize((drafts: AppModel['drafts']): ReadonlyArray<Candidate> =>
  Record.toEntries(drafts).flatMap(([key, draft]) => {
    const { sending, submission, outbox, error } = draft

    return submission === null ||
      sending ||
      (outbox === null && error === null) ||
      !unchangedDraft(draft, submission.input)
      ? []
      : [{ id: ThreadId.make(key), draft, input: submission.input }]
  }),
)

const threadIndex = Function.memoize(
  (threads: ReadonlyArray<ThreadSummary>) => new Map(threads.map((row) => [row.id, row])),
)

type Rows = ReturnType<typeof threadIndex>

const replyPlace = (rows: Rows, { id, draft: { side } }: Candidate) => {
  const row = rows.get(id)

  const parent =
    row !== undefined && isSideChat(row) ? row.coordinator : row === undefined && side?.parent

  const host = parent ? rows.get(parent) : row

  return (
    host && {
      row,
      title: host.title,
      target: parent ? { thread: parent, sideChat: id } : { thread: id },
    }
  )
}

const replyIssues = ({ model, queries: { workspace } }: AppScope): ReadonlyArray<SendIssue> => {
  const replies = unsettledReplies(model.drafts)

  if (replies.length === 0 || !AsyncResult.isSuccess(workspace)) {
    return []
  }

  const rows = threadIndex(workspace.value.threads)

  return replies.flatMap((reply) => {
    const { id, draft, input } = reply
    const place = replyPlace(rows, reply)

    if (!place || activeOutbox(model, id) !== undefined) {
      return []
    }

    const { row, title, target } = place

    return input.continuation && row?.status !== 'Failed'
      ? []
      : [
          {
            key: sendKey(id, input.inputId),
            state: draft.error === null ? ('Unconfirmed' as const) : failedState(draft.error),
            title,
            target,
          },
        ]
  })
}

const startIssues = (model: AppModel): ReadonlyArray<SendIssue> =>
  pendingStarts(model).map(({ request: { inputId, project, group }, failure }) => ({
    key: sendKey('new-chat', inputId),
    state: failure === null ? 'Unconfirmed' : failedState(failure),
    title: null,
    target: { newChat: true, ...(group !== undefined && { project, group }) },
  }))

const sendIssues = (scope: AppScope): ReadonlyArray<SendIssue> => [
  ...replyIssues(scope),
  ...startIssues(scope.model),
]

const confirmedStarts = ({ model, queries: { thread } }: AppScope) =>
  AsyncResult.isSuccess(thread)
    ? pendingStarts(model)
        .filter(({ request }) => confirmsStart(thread.value, request))
        .map(({ request: { inputId } }) =>
          Subscription.make(
            `started-${inputId}`,
            Stream.make(AppMessage.ConfirmedStart({ inputId, thread: thread.value.id })),
          ),
        )
    : []

const dismissedAlert = (key: string) => AppMessage.DismissedAlert({ key })

const retired = (scope: AppScope, issues: ReadonlyArray<SendIssue>) => {
  const { preferences, sendAlerts } = scope.model
  const trusted = trustsEnvironment(scope.model)

  return sendAlerts
    .filter(({ key, channel, level }) => {
      const issue = issues.find((entry) => entry.key === key)

      return (
        channel !== 'Sound' &&
        (issue === undefined ||
          !trusted ||
          viewedPlace(scope, issue.target) ||
          !canShow(channel, preferences) ||
          (channel === 'System' && level !== preferences.notificationContent))
      )
    })
    .map(({ key }) => Subscription.make(`retire-${key}`, Stream.make(dismissedAlert(key))))
}

export const sendSubscriptions = (scope: AppScope) => {
  if (scope.model.environments === null && scope.model.sendAlerts.length === 0) {
    return []
  }

  if (!AsyncResult.isSuccess(scope.queries.workspace)) {
    return retired(scope, [])
  }

  const issues = sendIssues(scope)

  return [
    Subscription.make(
      `sends-${JSON.stringify(issues)}`,
      Stream.make(AppMessage.ObservedSends({ issues })),
    ),
    ...retired(scope, issues),
    ...confirmedStarts(scope),
  ]
}

const observed = AppDef.update('ObservedSends', ($, { issues }) => {
  const { model } = $
  const environment = ownEnvironment(model)
  const known = model.sends

  const fresh =
    known === null || !model.parked || environment === undefined || !isTrusted(environment)
      ? []
      : issues.filter(({ key }) => !known.some((issue) => issue.key === key))

  const channel = channelFor(model)
  const level = channel === 'Toast' ? 'Preview' : model.preferences.notificationContent

  return $.evolve({
    sends: issues,
    sendAlerts: [...model.sendAlerts, ...fresh.map(({ key }) => ({ key, channel, level }))],
  })
    .emit(AppEvents.ReportedSends({ sends: issues }))
    .run(
      ...fresh.map((issue) =>
        AnnounceSend.make({
          key: issue.key,
          tag: JSON.stringify([environment?.id, issue.key]),
          channel,
          level,
          environment: environment?.name ?? '',
          issue,
          sound: model.preferences.completionSound,
        }).pipe(
          Command.map((clicked) =>
            clicked ? AppMessage.OpenedAlert({ key: issue.key }) : dismissedAlert(issue.key),
          ),
        ),
      ),
    )
})

export const dismissedSend = AppDef.update('DismissedAlert', ($, { key }) =>
  $.evolve({ sendAlerts: (alerts) => alerts.filter((alert) => alert.key !== key) }).run(
    Command.interrupt(AnnounceSend, { key }),
  ),
)

export const openedSend = AppDef.update('OpenedAlert', ($, { key }) => {
  const issue = sendIssues($).find((entry) => entry.key === key)
  const id = $.model.environments?.active ?? localId

  return $.combine(
    ($) => dismissedSend($, dismissedAlert(key)),
    ($) =>
      issue && trustsEnvironment($.model)
        ? $.emit(AppMessage.ChoseEnvironment({ id, ...issue.target }))
        : $.model,
  )
})

export const sendUpdates = {
  ObservedSends: observed,
  FailedChatSubmission: AppDef.update('FailedChatSubmission', ($, { inputId, reason }) =>
    $.model.creating === inputId
      ? $.evolve({ creating: null, newChatFailure: { inputId, reason } })
      : $.model,
  ),
}
