import { ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Command, Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'

import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import { saveDirtyParticipants, withParticipantDraft } from './app-participant-drafts.ts'
import { draftOf, edited, saved, scopeOf, settledSave } from './app-participant-edits.ts'
import { participantSendUpdates } from './app-participant-sends.ts'
import { openThread } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import { ParticipantField, ParticipantsHeading } from './workspace/components/ParticipantPanel.ts'
import { CreateParticipant, ShareAnswer } from './workspace/participant-commands.ts'
import {
  caughtUpDraft,
  chosenTarget,
  formLocked,
  formTitle,
  joinedTarget,
  newParticipantForm,
  recipientOf,
  refusedForm,
  shareKey,
} from './workspace/participants.ts'
import type { AnswerShare, ParticipantForm } from './workspace/participants.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { openedParticipants } from './workspace/worker-panel.ts'

const openableForm = ($: AppUpdate, conversation: ThreadId, id: ThreadId) => {
  const scope = scopeOf($, conversation)
  const detail = openThread($.queries.thread, conversation)

  return scope?.live && scope.view.collaboration && detail && scope.draft.form === null
    ? newParticipantForm(id, scope.participants, detail)
    : undefined
}

const openForm = ($: AppUpdate, conversation: ThreadId, id: ThreadId) => {
  const form = openableForm($, conversation, id)

  return form ? edited($, conversation, { ...draftOf($, conversation), form }) : $.model
}

const opened = AppDef.update('OpenedParticipants', ($, { conversation, id }) => {
  const empty = scopeOf($, conversation)?.participants.length === 0

  const focusesForm =
    empty && (draftOf($, conversation).form ?? openableForm($, conversation, id)) !== undefined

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
        ...(focusesForm ? [] : [HtmlCommand.focus(ParticipantsHeading, () => Component.noop)]),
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
    {
      ...scope.draft,
      form: {
        ...form,
        status: 'Saving',
        reason: null,
        keepsTarget: form.unconfirmed && form.keepsTarget,
      },
    },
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
      onSuccess: (participant) => AppMessage.AddedParticipant({ conversation, id, participant }),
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

const recordedForm = AppDef.update('SavedParticipantForm', ($, { conversation, id, saved }) => {
  const draft = draftOf($, conversation)
  const { form } = draft
  const title = form && formTitle(form)

  if (form?.id !== id || form.status !== 'Saving' || !title) {
    return $.model
  }

  const next = $.evolve({
    participants: (panel) =>
      withParticipantDraft(panel, conversation, {
        ...draft,
        form: saved
          ? { ...form, status: 'Sending' }
          : { ...form, status: 'Failed', reason: 'Unsaved' },
      }),
  })

  return saved ? next.run(createParticipant(conversation, form, title)) : next
})

const added = AppDef.update('AddedParticipant', ($, { conversation, id, participant }) => {
  const draft = draftOf($, conversation)
  const { form } = draft

  if (form?.id !== id) {
    return $.model
  }

  const listed = scopeOf($, conversation)?.view.participants.includes(participant)

  return saved($, conversation, {
    ...draft,
    form: null,
    target: joinedTarget(draft, participant),
    added: listed
      ? draft.added
      : [...draft.added, { id: participant, title: formTitle(form) ?? form.title }],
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
    $.combine(recordedForm, settledSave(conversation, saved)),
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
  ...participantSendUpdates,
  StartedParticipantWatch: AppDef.update('StartedParticipantWatch', ($) =>
    $.evolve({ participants: (panel) => ({ ...panel, watched: null, echoes: [] }) }),
  ),
  ReceivedParticipants: AppDef.update('ReceivedParticipants', ($, { conversation, view }) =>
    $.combine(
      ($) =>
        $.evolve({
          participants: (panel) => ({
            ...panel,
            watched: { conversation, view },
            echoes: view?.reconnecting ? [] : panel.echoes,
          }),
        }),
      ($) => {
        const draft = draftOf($, conversation)
        const next = view && caughtUpDraft(draft, view, $.model.participants.echoes)

        return next && next !== draft ? saved($, conversation, next) : $.model
      },
    ),
  ),
  ElapsedParticipantSaveDelay: saveDirtyParticipants,
  SettledParticipantSave: AppDef.update('SettledParticipantSave', ($, { conversation, saved }) =>
    $.combine(settledSave(conversation, saved)),
  ),
}
