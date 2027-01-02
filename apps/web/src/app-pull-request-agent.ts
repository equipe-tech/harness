import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { LinkedPullRequest, ThreadEnvironment } from '@harness/contracts/pull-request'
import { threadInputLength } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Record } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { HtmlCommand } from 'effect/ui/html'

import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import { listedThread, selectedId } from './app-queries.ts'
import { changedDraft, savedDraftUpdates } from './app-saved-drafts.ts'
import { composerThread } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import { FocusComposer } from './workspace/composer-field.ts'
import { acceptsRequest, checkedOut } from './workspace/pull-request-action.ts'
import type { AgentAction } from './workspace/pull-request-action.ts'
import { agentPrompt, checkPrompt, repeats } from './workspace/pull-request-prompts.ts'
import { currentEnvironment, linkedByKey } from './workspace/pull-request-state.ts'
import { idleStop } from './workspace/run-stop-state.ts'
import { blankDraft, pendingMessage } from './workspace/thread-draft.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'
import { hasOpenRun, isArchived } from './workspace/thread-summary.ts'

const emptyDraft = (draft: ThreadDraft) =>
  draft.message.text.trim() === '' &&
  draft.message.mentions.length === 0 &&
  draft.reply === null &&
  draft.images.length === 0 &&
  !draft.sending &&
  draft.submission === null &&
  draft.awaitingEcho === null &&
  draft.outbox === null

const submitsDirectly = ($: AppUpdate, detail: ThreadDetail, draft: ThreadDraft) =>
  !$.queries.thread.waiting &&
  !hasOpenRun(detail) &&
  emptyDraft(draft) &&
  pendingMessage(draft, detail) === undefined &&
  $.model.settingsSaves[detail.id]?.saving !== true &&
  !($.model.stops[detail.id] ?? idleStop).sending

const archivedThread = ($: AppUpdate, id: ThreadId) => {
  const summary = listedThread($.queries.workspace, id)

  return summary === undefined || isArchived(summary, $.model.archives[id])
}

const writable = ($: AppUpdate, id: ThreadId) =>
  AsyncResult.isSuccess($.queries.workspace) &&
  !$.queries.workspace.value.preview &&
  selectedId($.queries.workspace, $.model, $.props.selected) === id &&
  !archivedThread($, id)

const withRequest = (draft: ThreadDraft, prompt: string): ThreadDraft => {
  const { text } = draft.message

  if (text.includes(prompt)) {
    return draft
  }

  const appended = text.trim() === '' ? prompt : `${text.replace(/\n+$/u, '')}\n\n${prompt}`

  return { ...draft, message: { ...draft.message, text: appended }, recall: null }
}

const focusLater = (id: ThreadId) =>
  HtmlCommand.waitForPaint(() => AppMessage.RequestedComposerFocus({ id }))

const shownComposer = ($: AppUpdate) => {
  const { workerPanel, overlaidPanel } = $.model

  return $.evolve({
    workerPanel: () =>
      overlaidPanel || workerPanel.maximized ? { ...workerPanel, open: false } : workerPanel,
  })
}

const agentFeedback = (
  $: AppUpdate,
  id: ThreadId,
  result: { inputId: InputId } | { text: string },
) => {
  const selected = selectedId($.queries.workspace, $.model, $.props.selected) === id

  return $.evolve({
    pullRequests: (panel) => ({
      ...panel,
      ...(selected && { menu: null, notice: 'text' in result ? { id, text: result.text } : null }),
      deliveries:
        'inputId' in result
          ? { ...panel.deliveries, [id]: { inputId: result.inputId, confirmed: false } }
          : Record.remove(panel.deliveries, id),
    }),
  })
}

const refusal = (draft: ThreadDraft) => {
  if (draft.sending) {
    return 'Wait for the message to send, then try again.'
  }

  return draft.outbox !== null || draft.awaitingEcho?.retry !== undefined
    ? 'A message is still waiting to be delivered. Try again after it is sent.'
    : undefined
}

const revealedComposer = (id: ThreadId) => ($: AppUpdate) => shownComposer($).run(focusLater(id))

export const preparedDelivery = (
  $: AppUpdate,
  id: ThreadId,
  prompt: string,
  newInputId: InputId,
  kind: 'Action' | 'Line',
) => {
  const draft = $.model.drafts[id] ?? blankDraft

  const detail = composerThread($.queries.workspace, $.queries.thread, {
    ...$.model,
    selected: id,
  })

  const pending = pendingMessage(draft, detail)?.text

  if (kind === 'Line' ? pending?.includes(prompt) : repeats(pending, prompt)) {
    return { error: null }
  }

  const written = withRequest(draft, prompt)

  if (written.message.text.length > threadInputLength) {
    return {
      error:
        prompt.length > threadInputLength
          ? 'This comment is too long to send to the agent. Shorten it and try again.'
          : 'The message draft is too long to add this request.',
    }
  }

  const refused = refusal(draft)

  if (refused !== undefined) {
    return { error: refused, busy: true }
  }

  const direct = detail !== undefined && submitsDirectly($, detail, draft)

  return {
    send: (afterWrite: (next: AppUpdate) => ReturnType<typeof shownComposer>) =>
      $.combine(
        ($) => $.evolve({ drafts: (drafts) => ({ ...drafts, [id]: written }) }),
        changedDraft($.model, id),
        ($) =>
          direct
            ? savedDraftUpdates.SubmittedDraft($, AppMessage.SubmittedDraft({ id, newInputId }))
            : $.model,
        ($) =>
          agentFeedback(
            $,
            id,
            $.model.drafts[id]?.sending
              ? { inputId: newInputId }
              : { text: 'Added to the message draft.' },
          ),
        afterWrite,
      ),
  }
}

export const delivered = ($: AppUpdate, id: ThreadId, prompt: string, newInputId: InputId) => {
  const delivery = preparedDelivery($, id, prompt, newInputId, 'Action')

  if (delivery.send === undefined) {
    return delivery.error === null ? $.model : agentFeedback($, id, { text: delivery.error })
  }

  return delivery.send(revealedComposer(id))
}

const targetsCheckout = (
  action: AgentAction,
  { pullRequests }: ThreadEnvironment,
  linked: LinkedPullRequest | undefined,
) =>
  action === 'Create'
    ? checkedOut(pullRequests) === undefined
    : linked !== undefined && acceptsRequest(action, linked)

const requestedCheckFix = AppDef.update(
  'RequestedCheckFix',
  ($, { id, pullRequest, check, newInputId }) => {
    const linked = linkedByKey($.model.pullRequests, id, pullRequest)

    if (
      linked === undefined ||
      currentEnvironment($.model.pullRequests, id) === null ||
      !writable($, id) ||
      !acceptsRequest('Checks', linked)
    ) {
      return $.model
    }

    return linked.pullRequest.checkRuns.some((run) => run.id === check && run.state === 'Failing')
      ? delivered($, id, checkPrompt(linked.pullRequest, check), newInputId)
      : $.model
  },
)

const requestedAgentAction = AppDef.update(
  'RequestedAgentAction',
  ($, { id, pullRequest, action, newInputId }) => {
    const environment = currentEnvironment($.model.pullRequests, id)
    const linked = linkedByKey($.model.pullRequests, id, pullRequest)

    if (!environment || !writable($, id) || !targetsCheckout(action, environment, linked)) {
      return $.model
    }

    const prompt = agentPrompt(action, environment, linked)

    return prompt === undefined ? $.model : delivered($, id, prompt, newInputId)
  },
)

const requestedComposerFocus = AppDef.update('RequestedComposerFocus', ($, { id }) =>
  selectedId($.queries.workspace, $.model, $.props.selected) === id
    ? $.run(FocusComposer.make({}))
    : $.model,
)

export const pullRequestAgentUpdates = {
  RequestedAgentAction: requestedAgentAction,
  RequestedCheckFix: requestedCheckFix,
  RequestedComposerFocus: requestedComposerFocus,
}
