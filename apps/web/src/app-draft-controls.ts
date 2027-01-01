import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'

import { threadCommandContext, threadDrawer } from './app-commands.ts'
import type { Mentionable } from './app-commands.ts'
import { escapeMessage } from './app-escape.ts'
import type { WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { enterDraft, submitDraft } from './app-stop-retry.ts'
import type { FileRejection } from './workspace/attachment-draft.ts'
import { isUploading } from './workspace/attachment-draft.ts'
import { checkoutCopy } from './workspace/checkout-failure.ts'
import type { ImageControls } from './workspace/components/Composer.ts'
import { shownRow } from './workspace/components/ComposerDrawer.ts'
import { idleSettingsSave } from './workspace/components/ThreadModelMenu.ts'
import type { SettingsSave } from './workspace/components/ThreadModelMenu.ts'
import type { Caret } from './workspace/composer-trigger.ts'
import { isDisconnected, isRemote } from './workspace/environments.ts'
import type { MessageDraft } from './workspace/message-draft.ts'
import { steppedPrompt } from './workspace/prompt-history.ts'
import type { HistoryStep } from './workspace/prompt-history.ts'
import { runContinuation } from './workspace/run-continuation.ts'
import { composerNotice, outboxNotice } from './workspace/run-notice.ts'
import { stopBlocksRun } from './workspace/run-stop-state.ts'
import type { PickedSettings } from './workspace/side-chat-messages.ts'
import { asksBeside } from './workspace/side-command.ts'
import { unsentSide } from './workspace/side-start.ts'
import { blankDraft, draftBlocked, queuedRetry } from './workspace/thread-draft.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'
import { isRunning } from './workspace/thread-summary.ts'
import { composerFocus, threadComposerOwner } from './workspace/worker-panel.ts'

export type ChatMentions = Mentionable & { readonly connected: boolean }

type DraftDrawer = ReturnType<typeof threadDrawer>

const historyKey = (
  thread: ThreadDetail,
  draft: ThreadDraft,
  workers: Mentionable['workers'],
  step: typeof HistoryStep.Type,
) =>
  steppedPrompt(draft, thread, workers, step) === undefined
    ? undefined
    : AppMessage.SteppedPromptHistory({ id: thread.id, step })

const retryActions = (
  thread: ThreadDetail,
  draft: ThreadDraft,
  saving: boolean,
  stopping: boolean,
) => {
  const { id } = thread
  const retry = queuedRetry(draft, thread, saving || stopping)

  return {
    retry: retry && AppMessage.RetryQueuedDraft({ id, inputId: retry.inputId }),
    retryCancellation:
      draft.submission?.cancellation === 'Failed'
        ? AppMessage.CancelledDraftRetry({ id, inputId: draft.submission.input.inputId })
        : undefined,
    cancelRetry:
      retry && draft.outbox !== null
        ? AppMessage.CancelledDraftRetry({ id, inputId: retry.inputId })
        : undefined,
  }
}

const askControls = (
  thread: ThreadDetail,
  draft: ThreadDraft,
  { archived }: { readonly archived: boolean },
  ready: boolean,
) =>
  asksBeside(thread, draft.message) && {
    blocked: !ready || archived || draft.sending || isUploading(draft),
    continuation: undefined,
    running: false,
    stopping: false,
    stop: undefined,
    retry: undefined,
    cancelRetry: undefined,
    retryCancellation: undefined,
  }

const sideSettings = (id: ThreadId, { side }: ThreadDraft, summary: ThreadSummary | undefined) =>
  summary === undefined && unsentSide(side)
    ? (settings: typeof PickedSettings.Type) => AppMessage.PickedSideSettings({ id, settings })
    : undefined

const shownNotice = (
  state: AppModel,
  draft: ThreadDraft,
  { recovery, notice }: ReturnType<typeof composerNotice>,
) => {
  const remote = isRemote(state)
  const failure = remote && recovery ? checkoutCopy[recovery] : notice

  return {
    remote,
    recovery: remote ? undefined : recovery,
    notice: outboxNotice(draft, state.manualNavigation) ?? failure,
  }
}

const accountSettings = (state: AppModel) =>
  !isRemote(state) && AppMessage.PickedSettingsArea({ area: 'Providers' })

const disconnectedControls = (id: ThreadId, state: AppModel, drawer: DraftDrawer) => {
  if (!isDisconnected(state)) {
    return undefined
  }

  const shown = shownRow(drawer)

  return {
    disconnected: true,
    blocked: true,
    continuation: undefined,
    running: false,
    stopping: false,
    stop: undefined,
    retry: undefined,
    cancelRetry: undefined,
    retryCancellation: undefined,
    submit: undefined,
    entered: shown?.row ? enterDraft(id, shown) : undefined,
  }
}

export const renderDraft = (
  thread: ThreadDetail,
  state: AppModel,
  images: ImageControls<typeof AppMessage.Type>,
  mentionable: ChatMentions,
  pending: boolean,
  summary: ThreadSummary | undefined,
  workspace: WorkspaceResult,
) => {
  const { id, runId } = thread
  const draft = state.drafts[id] ?? blankDraft
  const save = state.settingsSaves[id] ?? idleSettingsSave
  const busy = save.saving || pending || isDisconnected(state)
  const addAccount = accountSettings(state)
  const context = threadCommandContext(thread, state, summary, mentionable.connected)
  const { stop, archive } = context
  const stopping = stopBlocksRun(stop, runId)
  const notice = composerNotice(thread, draft, stop, save.failure, archive.error)
  const drawer = threadDrawer(draft, context, mentionable, state.preferences.skillsInSlashMenu)

  return {
    message: draft.message,
    blocked: draftBlocked(draft, busy || stopping),
    continuation: runContinuation(thread, draft, { saving: busy, stopping }),
    now: state.sidebarNow,
    quota: {
      blocked: busy || stopping || draft.sending,
      preferences: state.preferences.models,
      addAccount,
    },
    sending: draft.sending,
    running: isRunning(thread),
    ...retryActions(thread, draft, save.saving, stopping),
    ...shownNotice(state, draft, notice),
    stopping,
    picker: state.preferences.models.picker,
    edit: (message: MessageDraft, caret: Caret, rejected: ReadonlyArray<FileRejection>) =>
      AppMessage.EditedDraft({ id, message, caret, rejected }),
    moved: (caret: Caret) => AppMessage.MovedCaret({ id, caret }),
    drawer,
    modelMenu: state.modelMenu === id,
    changedModelMenu: (open: boolean) => AppMessage.ChangedModelMenu({ id, open }),
    entered: enterDraft(id, shownRow(drawer)),
    submit: submitDraft(id),
    stop: runId === undefined ? undefined : () => AppMessage.RequestedStop({ id, runId }),
    keys: {
      escape: escapeMessage(state, thread, workspace),
      previous: historyKey(thread, draft, mentionable.workers, 'Previous'),
      next: historyKey(thread, draft, mentionable.workers, 'Next'),
    },
    mentionScope: mentionable.scope,
    changedSettingsSave: (change: typeof SettingsSave.Type) =>
      AppMessage.ChangedSettingsSave({ id, ...change }),
    images,
    focus: composerFocus(state.workerPanel, threadComposerOwner(thread)),
    pickedSettings: sideSettings(id, draft, summary),
    ...askControls(thread, draft, context, mentionable.connected && !save.saving),
    ...disconnectedControls(id, state, drawer),
  }
}
