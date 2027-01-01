import type { ThreadId } from '@harness/contracts/ids'
import type {
  SubmitThreadInput,
  ThreadDetail,
  ThreadSummary,
} from '@harness/contracts/workspace-rpc'
import { Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Subscription } from 'effect/ui'

import { chatThread } from './app-chat-thread.ts'
import { activeComposer } from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import { listedThread } from './app-queries.ts'
import { composerThread } from './app-sheet.ts'
import type { WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { changingThread } from './app-thread-delivery.ts'
import { isCheckoutFailure } from './workspace/checkout-failure.ts'
import { SendThreadInput } from './workspace/components/Composer.ts'
import { unchangedDraft } from './workspace/draft-submission.ts'
import { isDisconnected, isRemote } from './workspace/environments.ts'
import { idleStop, stopBlocksRun } from './workspace/run-stop-state.ts'
import { beginSideChat } from './workspace/side-chat-commands.ts'
import { unsentSide } from './workspace/side-start.ts'
import type { SideStart } from './workspace/side-start.ts'
import { echoedInput, queuedRetry } from './workspace/thread-draft.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'
import { hasOpenRun, isArchived, isWorker } from './workspace/thread-summary.ts'
import { isReconnecting } from './workspace/workspace-connection.ts'

export const submissionOutbox = (
  { model, queries }: AppUpdate,
  detail: ThreadDetail | undefined,
  input: SubmitThreadInput,
): ThreadDraft['outbox'] =>
  isRemote(model) && !input.continuation
    ? 'Manual'
    : detail && !input.continuation
      ? {
          navigation: model.manualNavigation,
          sequence: detail.sequence,
          disconnected: isReconnecting(queries.workspace),
        }
      : null

const automatic = (outbox: ThreadDraft['outbox'] | undefined) =>
  outbox && outbox !== 'Manual' ? outbox : undefined

const disconnectedOutbox = (draft: ThreadDraft, workspace: WorkspaceResult) => {
  const current = automatic(draft.outbox)

  return current && (current.disconnected || isReconnecting(workspace))
    ? { ...current, disconnected: true }
    : undefined
}

const correctableThreadFailure = (error: ThreadDraft['error']) =>
  isCheckoutFailure(error) || error === 'InvalidAccount' || error === 'InvalidSettings'

const rejectedOutbox = (
  draft: ThreadDraft,
  error: ThreadDraft['error'],
  workspace: WorkspaceResult,
): ThreadDraft['outbox'] => {
  if (error === 'Unavailable') {
    return disconnectedOutbox(draft, workspace) ?? draft.outbox
  }

  const { submission } = draft

  return draft.outbox === 'Manual' &&
    submission?.restored &&
    submission.input.attachmentIds?.length &&
    (draft.message.text.trim() === '' || correctableThreadFailure(error))
    ? 'Manual'
    : null
}

export const rejectedSubmission = (
  draft: ThreadDraft,
  error: ThreadDraft['error'],
  workspace: WorkspaceResult,
): ThreadDraft => ({
  ...draft,
  sending: false,
  error,
  continuedStop: null,
  outbox: rejectedOutbox(draft, error, workspace),
})

export const activeOutbox = (model: AppModel, id: ThreadId) => {
  const draft = model.drafts[id]
  const outbox = automatic(draft?.outbox)

  return draft?.submission && outbox?.navigation === model.manualNavigation
    ? {
        inputId: draft.submission.input.inputId,
        sending: draft.sending,
        disconnected: outbox.disconnected,
      }
    : undefined
}

type Connection = Pick<AppUpdate['queries'], 'workspace' | 'thread'>

const freshConnection = ({ workspace, thread }: Connection, id: ThreadId) =>
  AsyncResult.isSuccess(workspace) &&
  !workspace.waiting &&
  !workspace.value.reconnecting &&
  workspace.value.reconnectGeneration !== undefined &&
  AsyncResult.isSuccess(thread) &&
  !thread.waiting &&
  thread.value.id === id &&
  thread.value.reconnectGeneration === workspace.value.reconnectGeneration

export const draftConnectionSubscription = (model: AppModel, { workspace, thread }: Connection) => {
  if (!AsyncResult.isSuccess(thread) || !AsyncResult.isSuccess(workspace)) {
    return false
  }

  const { id } = thread.value
  const outbox = activeOutbox(model, id)

  if (!outbox) {
    return false
  }

  const { inputId } = outbox

  if (workspace.value.reconnecting) {
    return (
      !outbox.disconnected &&
      Subscription.make(
        `disconnected-${id}-${inputId}`,
        Stream.make(AppMessage.DisconnectedDraft({ id, inputId })),
      )
    )
  }

  return (
    outbox.disconnected &&
    !outbox.sending &&
    freshConnection({ workspace, thread }, id) &&
    Subscription.make(
      `reconnected-${id}-${inputId}`,
      Stream.make(AppMessage.ReconnectedDraft({ id, inputId })),
    )
  )
}

const disconnectedDraft = AppDef.update('DisconnectedDraft', ($, { id, inputId }) => {
  const draft = $.model.drafts[id]
  const outbox = automatic(draft?.outbox)

  return outbox &&
    draft?.submission?.input.inputId === inputId &&
    isReconnecting($.queries.workspace)
    ? $.evolve({
        drafts: (drafts) => ({
          ...drafts,
          [id]: { ...draft, outbox: { ...outbox, disconnected: true } },
        }),
      })
    : $.model
})

const startedSideChat = (input: SubmitThreadInput, side: SideStart) => {
  const { id, inputId } = input

  return beginSideChat(input, side).pipe(
    Command.match({
      onSuccess: (thread) =>
        thread === id
          ? AppMessage.AcceptedDraft({ id, inputId })
          : AppMessage.RejectedDraft({ id, inputId, reason: 'Unavailable' }),
      onFailure: ({ reason }) => AppMessage.RejectedDraft({ id, inputId, reason }),
    }),
  )
}

export const sendInput = (input: SubmitThreadInput, side: SideStart | null) => {
  const { id, inputId } = input
  const unsent = unsentSide(side)

  if (unsent) {
    return startedSideChat(input, unsent)
  }

  return SendThreadInput.make(input).pipe(
    Command.match({
      onSuccess: (receipt) =>
        receipt === inputId
          ? AppMessage.AcceptedDraft({ id, inputId })
          : AppMessage.RejectedDraft({ id, inputId, reason: 'Unavailable' }),
      onFailure: ({ reason }) => AppMessage.RejectedDraft({ id, inputId, reason }),
    }),
  )
}

const canResume = (row: ThreadSummary) =>
  !row.starting && !isWorker(row) && !isArchived(row) && !hasOpenRun(row)

const resumeTarget = ({ queries, model }: AppUpdate, id: ThreadId, sequence: number) => {
  const { workspace } = queries
  const thread = chatThread({ model, queries }, id)
  const detail = composerThread(workspace, thread, { ...model, selected: id })
  const summary = listedThread(workspace, id)

  return detail?.sequence === sequence &&
    canResume(detail) &&
    summary !== undefined &&
    canResume(summary) &&
    !changingThread(model, id) &&
    !stopBlocksRun(model.stops[id] ?? idleStop, detail.runId)
    ? detail
    : undefined
}

export const inactiveTarget = (model: AppModel) => model.parked || isDisconnected(model)

export const retryOutbox = ($: AppUpdate, draft: ThreadDraft, input: SubmitThreadInput) =>
  !inactiveTarget($.model) && unchangedDraft(draft, input)
    ? $.evolve({
        drafts: (drafts) => ({
          ...drafts,
          [input.id]: { ...draft, sending: true, error: null, outbox: 'Manual' as const },
        }),
      }).run(sendInput(input, draft.side))
    : $.model

const resumeInput = ($: AppUpdate, draft: ThreadDraft, id: ThreadId) => {
  const outbox = automatic(draft.outbox)

  if (outbox?.navigation !== $.model.manualNavigation || !activeComposer($, id)) {
    return undefined
  }

  const detail = resumeTarget($, id, outbox.sequence)

  return detail && queuedRetry(draft, detail, false)
}

const reconnectedDraft = AppDef.update('ReconnectedDraft', ($, { id, inputId }) => {
  const draft = $.model.drafts[id]
  const outbox = automatic(draft?.outbox)

  if (
    !outbox?.disconnected ||
    draft?.submission?.input.inputId !== inputId ||
    draft.sending ||
    !freshConnection({ workspace: $.queries.workspace, thread: chatThread($, id) }, id)
  ) {
    return $.model
  }

  const input = resumeInput($, draft, id)

  return input
    ? retryOutbox($, draft, input)
    : $.evolve({
        drafts: (drafts) => ({ ...drafts, [id]: { ...draft, outbox: 'Manual' as const } }),
      })
})

export const deliveryTarget = ($: AppUpdate, draft: ThreadDraft, id: ThreadId) => {
  if (inactiveTarget($.model) || !activeComposer($, id) || changingThread($.model, id)) {
    return false
  }

  const { workspace } = $.queries
  const thread = chatThread($, id)
  const detail = composerThread(workspace, thread, { ...$.model, selected: id })

  if (AsyncResult.isInitial(workspace)) {
    return draft.outbox === null
  }

  return (
    detail !== undefined &&
    !thread.waiting &&
    !isWorker(detail) &&
    !stopBlocksRun($.model.stops[id] ?? idleStop, detail.runId) &&
    echoedInput(detail, draft) === undefined
  )
}

const heldAfterSave = (
  $: AppUpdate,
  draft: ThreadDraft,
  input: SubmitThreadInput,
  pending: boolean,
): ThreadDraft['outbox'] | undefined => {
  const current = automatic(draft.outbox)

  if (!unchangedDraft(draft, input)) {
    return null
  }

  if (isRemote($.model)) {
    return deliveryTarget($, draft, input.id) ? undefined : 'Manual'
  }

  if (unsentSide(draft.side)) {
    return disconnectedOutbox(draft, $.queries.workspace)
  }

  if (
    (pending && current?.navigation !== $.model.manualNavigation) ||
    !deliveryTarget($, draft, input.id)
  ) {
    return draft.outbox && 'Manual'
  }

  return disconnectedOutbox(draft, $.queries.workspace)
}

const savedSubmission = AppDef.update(
  'SavedSubmission',
  ($, { id, inputId, pending, navigation }) => {
    const draft = $.model.drafts[id]

    if (!draft?.sending || draft.submission?.input.inputId !== inputId) {
      return $.model
    }

    const { input } = draft.submission

    const outbox =
      navigation !== undefined && navigation !== $.model.manualNavigation
        ? ('Manual' as const)
        : heldAfterSave($, draft, input, pending)

    return outbox === undefined
      ? $.run(sendInput(input, draft.side))
      : $.evolve({
          drafts: (drafts) => ({ ...drafts, [id]: { ...draft, outbox, sending: false } }),
        })
  },
)

export const outboxUpdates = {
  SavedSubmission: savedSubmission,
  DisconnectedDraft: disconnectedDraft,
  ReconnectedDraft: reconnectedDraft,
}
