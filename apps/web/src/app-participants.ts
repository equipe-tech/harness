import { ThreadId } from '@harness/contracts/ids'
import type { InputId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Array as Arr } from 'effect'
import { Command, Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'

import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import {
  saveDirtyParticipants,
  saveParticipants,
  savingParticipantDraft,
  withParticipantDraft,
} from './app-participant-drafts.ts'
import { participantScope } from './app-participant-watch.ts'
import { finishDraftFlush } from './app-saved-drafts.ts'
import { openThread } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import { ParticipantField, ParticipantsHeading } from './workspace/components/ParticipantPanel.ts'
import {
  CreateParticipant,
  DirectParticipant,
  ShareAnswer,
} from './workspace/participant-commands.ts'
import {
  caughtUpDraft,
  chosenTarget,
  failedAttempt,
  formLocked,
  formTitle,
  joinedTarget,
  newParticipantForm,
  participantDraft,
  recipientBlock,
  recipientOf,
  refusedForm,
  reopenedText,
  shareKey,
  textProblem,
} from './workspace/participants.ts'
import type { AnswerShare, ParticipantDraft, ParticipantForm } from './workspace/participants.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { openedParticipants } from './workspace/worker-panel.ts'

const scopeOf = ({ model, queries }: AppUpdate, conversation: ThreadId) =>
  participantScope(model, queries.workspace, conversation)

const draftOf = ({ model }: AppUpdate, conversation: ThreadId) =>
  participantDraft(model.participants, conversation)

const edited = ($: AppUpdate, conversation: ThreadId, draft: ParticipantDraft) =>
  $.evolve({
    participants: (panel) => ({
      ...withParticipantDraft(panel, conversation, draft),
      unsaved: Arr.union(panel.unsaved, [conversation]),
    }),
  })

const saved = (
  $: AppUpdate,
  conversation: ThreadId,
  draft: ParticipantDraft,
  settled?: (saved: boolean) => typeof AppMessage.Type,
) =>
  $.evolve({
    participants: (panel) =>
      savingParticipantDraft(withParticipantDraft(panel, conversation, draft), conversation),
  }).run(saveParticipants(conversation, draft, settled))

const settledSave = (conversation: ThreadId, success: boolean) =>
  AppDef.update(($) =>
    $.combine(
      ($) =>
        $.evolve({
          participants: (panel) => ({
            ...panel,
            saving: panel.saving - 1,
            failedSaves: success
              ? Arr.difference(panel.failedSaves, [conversation])
              : Arr.union(panel.failedSaves, [conversation]),
          }),
        }),
      finishDraftFlush,
    ),
  )

const openForm = ($: AppUpdate, conversation: ThreadId, id: ThreadId) => {
  const scope = scopeOf($, conversation)
  const detail = openThread($.queries.thread, conversation)

  return scope?.live && scope.view.collaboration && detail && scope.draft.form === null
    ? edited($, conversation, {
        ...scope.draft,
        form: newParticipantForm(id, scope.participants, detail),
      })
    : $.model
}

const opened = AppDef.update('OpenedParticipants', ($, { conversation, id }) => {
  const scope = scopeOf($, conversation)
  const empty = scope?.participants.length === 0
  const pinned = $.model.selected === conversation

  return $.combine(
    ($) =>
      $.evolve({
        selected: conversation,
        workerPanel: (panel) => openedParticipants(panel, conversation),
      }).run(
        ...(pinned
          ? []
          : [RememberThread.make({ id: conversation, replace: true }).pipe(Command.asNoop)]),
        ...(empty ? [] : [HtmlCommand.focus(ParticipantsHeading, () => Component.noop)]),
      ),
    ($) => (empty ? openForm($, conversation, id) : $.model),
  )
})

const editedForm = (
  $: AppUpdate,
  conversation: ThreadId,
  change: Partial<Pick<ParticipantForm, 'title' | 'settings'>>,
) => {
  const draft = draftOf($, conversation)

  return draft.form && !formLocked(draft.form)
    ? edited($, conversation, {
        ...draft,
        form: { ...draft.form, ...change, status: 'Editing', reason: null },
      })
    : $.model
}

const submittedForm = AppDef.update('SubmittedParticipant', ($, { conversation }) => {
  const scope = scopeOf($, conversation)
  const form = scope?.draft.form

  if (
    !scope?.live ||
    !scope.view.collaboration ||
    !form ||
    form.status === 'Saving' ||
    form.status === 'Sending' ||
    formTitle(form) === undefined
  ) {
    return $.model
  }

  return saved(
    $,
    conversation,
    { ...scope.draft, form: { ...form, status: 'Saving', reason: null, keepsTarget: false } },
    (saved) => AppMessage.SavedParticipantForm({ conversation, id: form.id, saved }),
  )
})

const createParticipant = (conversation: ThreadId, form: ParticipantForm, title: string) => {
  const { id } = form
  const { model, thinking, speed, account } = form.settings

  return CreateParticipant.make({
    conversation,
    id,
    title,
    model,
    thinking,
    speed,
    ...(account && { account }),
  }).pipe(
    Command.match({
      onSuccess: () => AppMessage.AddedParticipant({ conversation, id }),
      onFailure: ({ reason }) =>
        AppMessage.RefusedParticipant({
          conversation,
          id,
          reason,
          next: ThreadId.make(crypto.randomUUID()),
        }),
    }),
  )
}

const sentForm = AppDef.update('SavedParticipantForm', ($, { conversation, id }) => {
  const draft = draftOf($, conversation)
  const { form } = draft
  const title = form && formTitle(form)

  return form?.id === id && form.status === 'Saving' && title
    ? $.evolve({
        participants: (panel) =>
          withParticipantDraft(panel, conversation, {
            ...draft,
            form: { ...form, status: 'Sending' },
          }),
      }).run(createParticipant(conversation, form, title))
    : $.model
})

const added = AppDef.update('AddedParticipant', ($, { conversation, id }) => {
  const draft = draftOf($, conversation)
  const { form } = draft

  if (form?.id !== id) {
    return $.model
  }

  const listed = scopeOf($, conversation)?.view.participants.includes(id)

  return saved($, conversation, {
    ...draft,
    form: null,
    target: joinedTarget(draft, id),
    added: listed ? draft.added : [...draft.added, { id, title: formTitle(form) ?? form.title }],
  })
})

const outgoingDraft = ($: AppUpdate, conversation: ThreadId, inputId: InputId) => {
  const draft = draftOf($, conversation)

  return draft.outgoing?.inputId === inputId ? { ...draft, outgoing: draft.outgoing } : undefined
}

type Outgoing = NonNullable<ReturnType<typeof outgoingDraft>>

const send = ($: AppUpdate, conversation: ThreadId, draft: Outgoing) => {
  const { participant, inputId, text } = draft.outgoing

  return $.evolve({
    participants: (panel) =>
      withParticipantDraft(panel, conversation, {
        ...draft,
        outgoing: { ...draft.outgoing, status: 'Sending', reason: null },
      }),
  }).run(
    DirectParticipant.make({ conversation, participant, inputId, text }).pipe(
      Command.match({
        onSuccess: () => AppMessage.AcceptedParticipantMessage({ conversation, inputId }),
        onFailure: ({ reason }: WorkspaceError) =>
          AppMessage.RefusedParticipantMessage({ conversation, inputId, reason }),
      }),
    ),
  )
}

const submittedMessage = AppDef.update(
  'SubmittedParticipantMessage',
  ($, { conversation, inputId }) => {
    const scope = scopeOf($, conversation)
    const recipient = scope && recipientOf(scope.participants, scope.draft)

    if (
      !scope?.live ||
      !scope.view.collaboration ||
      !recipient ||
      scope.draft.outgoing ||
      textProblem(scope.draft.text) ||
      recipientBlock(recipient, scope.view, scope.draft)
    ) {
      return $.model
    }

    return saved(
      $,
      conversation,
      {
        ...scope.draft,
        text: '',
        target: recipient.id,
        outgoing: {
          participant: recipient.id,
          inputId,
          text: scope.draft.text,
          status: 'Saving',
          reason: null,
          unconfirmed: false,
        },
      },
      (saved) => AppMessage.SavedParticipantMessage({ conversation, inputId, saved }),
    )
  },
)

const reopened = AppDef.update('ReopenedParticipantMessage', ($, { conversation, inputId }) => {
  const draft = outgoingDraft($, conversation, inputId)

  if (draft?.outgoing.status !== 'Failed' || draft.outgoing.unconfirmed) {
    return $.model
  }

  const { outgoing, text, target } = draft

  return text.trim() === '' || target === outgoing.participant
    ? saved($, conversation, {
        ...draft,
        text: reopenedText(outgoing.text, text),
        target: outgoing.participant,
        outgoing: null,
      }).run(HtmlCommand.focus(ParticipantField, () => Component.noop))
    : $.model
})

const accepted = AppDef.update('AcceptedParticipantMessage', ($, { conversation, inputId }) => {
  const draft = outgoingDraft($, conversation, inputId)

  if (!draft) {
    return $.model
  }

  const { participant, text } = draft.outgoing
  const messages = scopeOf($, conversation)?.view.messages
  const echoed = messages?.some((message) => message.inputId === inputId)

  return saved($, conversation, {
    ...draft,
    outgoing: null,
    accepted: echoed ? draft.accepted : [...draft.accepted, { participant, inputId, text }],
  })
})

const withShare = ($: AppUpdate, key: string, share: AnswerShare) =>
  $.evolve({
    participants: (panel) => ({ ...panel, shares: { ...panel.shares, [key]: share } }),
  })

const requestedShare = AppDef.update(
  'RequestedAnswerShare',
  ($, { conversation, participant, inputId }) => {
    const scope = scopeOf($, conversation)
    const target = { conversation, participant, inputId }
    const key = shareKey(conversation, target)
    const status = $.model.participants.shares[key]?.status

    const answered = scope?.view.messages.some(
      (message) =>
        message.participant === participant &&
        message.inputId === inputId &&
        message.state === 'Completed' &&
        message.answer !== undefined,
    )

    if (
      !scope?.live ||
      !scope.view.collaboration ||
      !answered ||
      status === 'Sharing' ||
      status === 'Shared'
    ) {
      return $.model
    }

    const settled = (error: WorkspaceError['reason'] | null) =>
      AppMessage.SettledAnswerShare({ ...target, error })

    return withShare($, key, { status: 'Sharing', reason: null }).run(
      ShareAnswer.make(target).pipe(
        Command.match({
          onSuccess: () => settled(null),
          onFailure: ({ reason }) => settled(reason),
        }),
      ),
    )
  },
)

export const participantUpdates = {
  RequestedAnswerShare: requestedShare,
  SettledAnswerShare: AppDef.update('SettledAnswerShare', ($, { conversation, error, ...target }) =>
    withShare($, shareKey(conversation, target), {
      status: error === null ? 'Shared' : 'Failed',
      reason: error,
    }),
  ),
  OpenedParticipants: opened,
  OpenedParticipantForm: AppDef.update('OpenedParticipantForm', ($, { conversation, id }) =>
    openForm($, conversation, id),
  ),
  EditedParticipantTitle: AppDef.update('EditedParticipantTitle', ($, { conversation, title }) =>
    editedForm($, conversation, { title }),
  ),
  PickedParticipantSettings: AppDef.update(
    'PickedParticipantSettings',
    ($, { conversation, settings }) => editedForm($, conversation, { settings }),
  ),
  CancelledParticipant: AppDef.update('CancelledParticipant', ($, { conversation }) => {
    const draft = draftOf($, conversation)

    return draft.form?.status === 'Editing' || draft.form?.status === 'Failed'
      ? saved($, conversation, { ...draft, form: null })
      : $.model
  }),
  SubmittedParticipant: submittedForm,
  SavedParticipantForm: AppDef.update('SavedParticipantForm', ($, { conversation, saved }) =>
    $.combine(sentForm, settledSave(conversation, saved)),
  ),
  AddedParticipant: added,
  RefusedParticipant: AppDef.update('RefusedParticipant', ($, { conversation, id, ...refusal }) => {
    const draft = draftOf($, conversation)

    return draft.form?.id === id
      ? saved($, conversation, {
          ...draft,
          form: refusedForm(draft.form, refusal.reason, refusal.next),
        })
      : $.model
  }),
  PickedRecipient: AppDef.update('PickedRecipient', ($, { conversation, participant }) => {
    const draft = draftOf($, conversation)

    return edited($, conversation, { ...draft, ...chosenTarget(draft, participant) }).run(
      HtmlCommand.focus(ParticipantField, () => Component.noop),
    )
  }),
  EditedParticipantText: AppDef.update('EditedParticipantText', ($, { conversation, text }) => {
    const draft = draftOf($, conversation)
    const scope = scopeOf($, conversation)
    const recipient = scope && recipientOf(scope.participants, draft)

    return edited($, conversation, {
      ...draft,
      ...chosenTarget(draft, draft.target ?? recipient?.id ?? null),
      text,
    })
  }),
  SubmittedParticipantMessage: submittedMessage,
  SavedParticipantMessage: AppDef.update(
    'SavedParticipantMessage',
    ($, { conversation, inputId, saved }) =>
      $.combine(
        ($) => {
          const draft = outgoingDraft($, conversation, inputId)

          return draft?.outgoing.status === 'Saving' ? send($, conversation, draft) : $.model
        },
        settledSave(conversation, saved),
      ),
  ),
  RetriedParticipantMessage: AppDef.update(
    'RetriedParticipantMessage',
    ($, { conversation, inputId }) => {
      const draft = outgoingDraft($, conversation, inputId)

      return draft?.outgoing.status === 'Failed' && scopeOf($, conversation)?.live
        ? send($, conversation, draft)
        : $.model
    },
  ),
  ReopenedParticipantMessage: reopened,
  AcceptedParticipantMessage: accepted,
  RefusedParticipantMessage: AppDef.update(
    'RefusedParticipantMessage',
    ($, { conversation, inputId, reason }) => {
      const draft = outgoingDraft($, conversation, inputId)

      return draft
        ? saved($, conversation, {
            ...draft,
            outgoing: { ...draft.outgoing, ...failedAttempt(reason) },
          })
        : $.model
    },
  ),
  StartedParticipantWatch: AppDef.update('StartedParticipantWatch', ($) =>
    $.evolve({ participants: (panel) => ({ ...panel, watched: null }) }),
  ),
  ReceivedParticipants: AppDef.update('ReceivedParticipants', ($, { conversation, view }) =>
    $.combine(
      ($) =>
        $.evolve({
          participants: (panel) => ({ ...panel, watched: { conversation, view } }),
        }),
      ($) => {
        const draft = draftOf($, conversation)
        const next = view && caughtUpDraft(draft, view)

        return next && next !== draft ? saved($, conversation, next) : $.model
      },
    ),
  ),
  ElapsedParticipantSaveDelay: saveDirtyParticipants,
  SettledParticipantSave: AppDef.update('SettledParticipantSave', ($, { conversation, saved }) =>
    $.combine(settledSave(conversation, saved)),
  ),
}
