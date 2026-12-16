import { InputId } from '@harness/contracts/ids'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import { SteerThreadRun as SteerInput, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Subscription } from 'effect/ui'

import { activeComposer } from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import { currentSteerView } from './app-draft-actions.ts'
import { listedThread } from './app-queries.ts'
import { composerThread } from './app-sheet.ts'
import type { WorkspaceResult } from './app-sheet.ts'
import { AppMessage, idleStop, stopBlocksRun } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { changingThread } from './app-thread-delivery.ts'
import { SendThreadInput } from './workspace/components/Composer.ts'
import { unchangedDraft } from './workspace/draft-submission.ts'
import { WorkspaceClient, workspaceFailure } from './workspace/services/WorkspaceClient.ts'
import { acceptsDraft, echoedInput, isContinuation, targetRun } from './workspace/thread-draft.ts'
import type { DraftInput, ThreadDraft } from './workspace/thread-draft.ts'
import { isArchived, isWorker } from './workspace/thread-summary.ts'

type Update = Parameters<typeof activeComposer>[0]

export class SteerThreadRun extends Command.Service<SteerThreadRun>()('workspace/SteerThreadRun', {
  args: SteerInput.fields,
  success: InputId,
  error: WorkspaceError,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (input) => client.SteerThreadRun(input).pipe(Effect.mapError(workspaceFailure)),
    ),
  )
}

const disconnected = (workspace: WorkspaceResult) =>
  AsyncResult.isSuccess(workspace) && workspace.value.reconnecting === true

export const submissionOutbox = (
  { model, queries }: Update,
  detail: ThreadDetail | undefined,
  input: DraftInput,
): ThreadDraft['outbox'] =>
  detail && !isContinuation(input)
    ? {
        navigation: model.manualNavigation,
        sequence: detail.sequence,
        disconnected: disconnected(queries.workspace),
      }
    : null

const automatic = (outbox: ThreadDraft['outbox'] | undefined) =>
  outbox && outbox !== 'Manual' ? outbox : undefined

export const disconnectedOutbox = (draft: ThreadDraft, workspace: WorkspaceResult) => {
  const current = automatic(draft.outbox)

  return current && (current.disconnected || disconnected(workspace))
    ? { ...current, disconnected: true }
    : undefined
}

const activeOutbox = (model: AppModel, id: ThreadId) => {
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

type Connection = Pick<Update['queries'], 'workspace' | 'thread'>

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

  return outbox && draft?.submission?.input.inputId === inputId && disconnected($.queries.workspace)
    ? $.evolve({
        drafts: (drafts) => ({
          ...drafts,
          [id]: { ...draft, outbox: { ...outbox, disconnected: true } },
        }),
      })
    : $.model
})

export const sendInput = (input: DraftInput) => {
  const { id, inputId } = input

  const result = Command.match({
    onSuccess: (receipt: InputId) =>
      receipt === inputId
        ? AppMessage.AcceptedDraft({ id, inputId })
        : AppMessage.RejectedDraft({ id, inputId, reason: 'Unavailable' }),
    onFailure: ({ reason }: WorkspaceError) => AppMessage.RejectedDraft({ id, inputId, reason }),
  })

  return 'runId' in input
    ? SteerThreadRun.make(input).pipe(result)
    : SendThreadInput.make(input).pipe(result)
}

const canResume = (row: ThreadSummary, input: DraftInput) =>
  !row.starting &&
  !isWorker(row) &&
  !isArchived(row) &&
  ('runId' in input ? row.status === 'Running' : row.status !== 'Running') &&
  row.status !== 'Waiting'

const resumeTarget = (
  $: Update,
  draft: ThreadDraft,
  input: DraftInput,
  outbox: NonNullable<ReturnType<typeof automatic>>,
) => {
  const { id } = input
  const { workspace, thread } = $.queries
  const summary = listedThread(workspace, id)

  return outbox.navigation === $.model.manualNavigation &&
    AsyncResult.isSuccess(thread) &&
    thread.value.sequence === outbox.sequence &&
    !isArchived(thread.value) &&
    summary !== undefined &&
    canResume(summary, input) &&
    deliveryTarget($, draft, id, targetRun(input))
    ? input
    : undefined
}

export const retryOutbox = ($: Update, draft: ThreadDraft, input: DraftInput) =>
  unchangedDraft(draft, input)
    ? $.evolve({
        drafts: (drafts) => ({
          ...drafts,
          [input.id]: { ...draft, sending: true, error: null, outbox: 'Manual' as const },
        }),
      }).run(sendInput(input))
    : $.model

const reconnectedDraft = AppDef.update('ReconnectedDraft', ($, { id, inputId }) => {
  const draft = $.model.drafts[id]
  const outbox = automatic(draft?.outbox)

  if (
    !outbox?.disconnected ||
    draft?.submission?.input.inputId !== inputId ||
    draft.sending ||
    !freshConnection($.queries, id)
  ) {
    return $.model
  }

  const input = resumeTarget($, draft, draft.submission.input, outbox)

  return input
    ? retryOutbox($, draft, input)
    : $.evolve({
        drafts: (drafts) => ({ ...drafts, [id]: { ...draft, outbox: 'Manual' as const } }),
      })
})

const initialSubmission = (
  workspace: WorkspaceResult,
  draft: ThreadDraft,
  runId: RunId | undefined,
) =>
  AsyncResult.isInitial(workspace) &&
  runId === undefined &&
  draft.outbox === null &&
  draft.awaitingEcho === null

export const deliveryTarget = (
  $: Update,
  draft: ThreadDraft,
  id: ThreadId,
  runId: RunId | undefined,
) => {
  if (!activeComposer($, id) || changingThread($.model, id)) {
    return false
  }

  const { workspace, thread } = $.queries
  const detail = composerThread(workspace, thread, { ...$.model, selected: id })

  if (detail === undefined) {
    return initialSubmission(workspace, draft, runId)
  }

  return (
    !thread.waiting &&
    currentSteerView(detail, workspace, draft) &&
    acceptsDraft(detail, runId) &&
    !stopBlocksRun($.model.stops[id] ?? idleStop, detail.runId) &&
    echoedInput(detail, draft) === undefined
  )
}

const heldAfterSave = (
  $: Update,
  draft: ThreadDraft,
  input: DraftInput,
  pending: boolean,
): ThreadDraft['outbox'] | undefined => {
  const current = automatic(draft.outbox)

  if (!unchangedDraft(draft, input)) {
    return null
  }

  if (
    (pending && current?.navigation !== $.model.manualNavigation) ||
    !deliveryTarget($, draft, input.id, targetRun(input))
  ) {
    return draft.outbox && 'Manual'
  }

  return disconnectedOutbox(draft, $.queries.workspace)
}

const savedSubmission = AppDef.update('SavedSubmission', ($, { id, inputId, pending }) => {
  const draft = $.model.drafts[id]

  if (!draft?.sending || draft.submission?.input.inputId !== inputId) {
    return $.model
  }

  const { input } = draft.submission
  const outbox = heldAfterSave($, draft, input, pending)

  return outbox === undefined
    ? $.run(sendInput(input))
    : $.evolve({
        drafts: (drafts) => ({ ...drafts, [id]: { ...draft, outbox, sending: false } }),
      })
})

export const outboxUpdates = {
  SavedSubmission: savedSubmission,
  DisconnectedDraft: disconnectedDraft,
  ReconnectedDraft: reconnectedDraft,
}
