import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Command, Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'

import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import { withParticipantDraft } from './app-participant-drafts.ts'
import { draftOf, saved, scopeOf, settledSave } from './app-participant-edits.ts'
import type { ParticipantScope } from './app-participant-watch.ts'
import { AppMessage } from './app-state.ts'
import { ParticipantField } from './workspace/components/ParticipantPanel.ts'
import { DirectParticipant } from './workspace/participant-commands.ts'
import {
  caughtUpDraft,
  failedAttempt,
  recipientBlock,
  recipientOf,
  reopenedText,
  textProblem,
} from './workspace/participants.ts'
import type { ParticipantDraft } from './workspace/participants.ts'

const outgoingDraft = ($: AppUpdate, conversation: ThreadId, inputId: InputId) => {
  const draft = draftOf($, conversation)

  return draft.outgoing?.inputId === inputId ? { ...draft, outgoing: draft.outgoing } : undefined
}

type Outgoing = NonNullable<ReturnType<typeof outgoingDraft>>

const send = ($: AppUpdate, conversation: ThreadId, draft: Outgoing) => {
  const { participant, inputId, text, status } = draft.outgoing
  const echoed = status === 'Saving' && scopeOf($, conversation)?.live
  const waiting = new Set(draft.accepted.map((receipt) => receipt.inputId))

  return $.evolve({
    participants: (panel) => ({
      ...withParticipantDraft(panel, conversation, {
        ...draft,
        outgoing: { ...draft.outgoing, status: 'Sending', reason: null },
      }),
      echoes: echoed ? [...panel.echoes.filter((id) => waiting.has(id)), inputId] : panel.echoes,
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

const recordMessage = ($: AppUpdate, conversation: ThreadId, draft: Outgoing) => {
  const { inputId } = draft.outgoing

  return saved($, conversation, draft, (saved) =>
    AppMessage.SavedParticipantMessage({ conversation, inputId, saved }),
  )
}

const recordedMessage = AppDef.update(
  'SavedParticipantMessage',
  ($, { conversation, inputId, saved }) => {
    const draft = outgoingDraft($, conversation, inputId)

    if (draft?.outgoing.status !== 'Saving') {
      return $.model
    }

    return saved
      ? send($, conversation, draft)
      : $.evolve({
          participants: (panel) =>
            withParticipantDraft(panel, conversation, {
              ...draft,
              outgoing: { ...draft.outgoing, ...failedAttempt('Unsaved') },
            }),
        })
  },
)

const retried = AppDef.update('RetriedParticipantMessage', ($, { conversation, inputId }) => {
  const draft = outgoingDraft($, conversation, inputId)

  if (draft?.outgoing.status !== 'Failed' || !scopeOf($, conversation)?.live) {
    return $.model
  }

  return draft.outgoing.reason === 'Unsaved'
    ? recordMessage($, conversation, {
        ...draft,
        outgoing: { ...draft.outgoing, status: 'Saving', reason: null },
      })
    : send($, conversation, draft)
})

const readyRecipient = ({ live, view, draft, participants }: ParticipantScope) => {
  if (
    !live ||
    !view.collaboration ||
    view.rosterOnly ||
    draft.outgoing ||
    textProblem(draft.text)
  ) {
    return undefined
  }

  const recipient = recipientOf(participants, draft)

  return recipient && !recipientBlock(recipient, view, draft) ? recipient : undefined
}

const submittedMessage = AppDef.update(
  'SubmittedParticipantMessage',
  ($, { conversation, inputId }) => {
    const scope = scopeOf($, conversation)
    const recipient = scope && readyRecipient(scope)

    if (!recipient) {
      return $.model
    }

    return recordMessage($, conversation, {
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
    })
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
  const view = scopeOf($, conversation)?.view

  const next: ParticipantDraft = {
    ...draft,
    outgoing: null,
    accepted: [...draft.accepted, { participant, inputId, text }],
  }

  return saved(
    $,
    conversation,
    view ? caughtUpDraft(next, view, $.model.participants.echoes) : next,
  )
})

export const participantSendUpdates = {
  SubmittedParticipantMessage: submittedMessage,
  SavedParticipantMessage: AppDef.update('SavedParticipantMessage', ($, { conversation, saved }) =>
    $.combine(recordedMessage, settledSave(conversation, saved)),
  ),
  RetriedParticipantMessage: retried,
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
}
