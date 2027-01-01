import type { ThreadId } from '@harness/contracts/ids'
import { Array as Arr, Effect, Hash, Record, Stream } from 'effect'
import { Command, Subscription } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { AppMessage } from './app-state.ts'
import { blankParticipantDraft, participantDraft } from './workspace/participants.ts'
import type { ParticipantDraft, ParticipantPanel } from './workspace/participants.ts'
import { draftSaveDelay } from './workspace/saved-drafts.ts'
import { SaveParticipantDraft } from './workspace/saved-participant-drafts.ts'

export const withParticipantDraft = (
  panel: ParticipantPanel,
  conversation: ThreadId,
  draft: ParticipantDraft,
): ParticipantPanel => ({ ...panel, drafts: { ...panel.drafts, [conversation]: draft } })

export const savingParticipantDraft = (
  panel: ParticipantPanel,
  conversation: ThreadId,
): ParticipantPanel => ({
  ...panel,
  saving: panel.saving + 1,
  unsaved: Arr.difference(panel.unsaved, [conversation]),
})

export const saveParticipants = (
  conversation: ThreadId,
  { text, target, form, outgoing }: ParticipantDraft,
  settled: (saved: boolean) => typeof AppMessage.Type = (saved) =>
    AppMessage.SettledParticipantSave({ conversation, saved }),
) =>
  SaveParticipantDraft.make({ conversation, text, target, form, outgoing }).pipe(
    Command.match({ onSuccess: () => settled(true), onFailure: () => settled(false) }),
  )

export const erasedParticipantDraft = (conversation: ThreadId) =>
  AppDef.update(($) => {
    const { drafts, watched } = $.model.participants
    const erased = { watched: watched?.conversation === conversation ? null : watched }

    return drafts[conversation] === undefined
      ? $.evolve({ participants: (panel) => ({ ...panel, ...erased }) })
      : $.evolve({
          participants: (panel) => ({
            ...savingParticipantDraft(panel, conversation),
            ...erased,
            drafts: Record.remove(panel.drafts, conversation),
          }),
        }).run(saveParticipants(conversation, blankParticipantDraft))
  })

export const participantSaveSubscription = ({ drafts, unsaved }: ParticipantPanel) =>
  unsaved.length > 0 &&
  Subscription.make(
    'draft-save-participants',
    unsaved.map((conversation) => Hash.hash(drafts[conversation])),
    () =>
      Stream.fromEffect(
        Effect.as(Effect.sleep(draftSaveDelay), AppMessage.ElapsedParticipantSaveDelay()),
      ),
  )

export const saveDirtyParticipants = AppDef.update(($) => {
  const { participants } = $.model
  const { unsaved } = participants

  return unsaved.length === 0
    ? $.model
    : $.evolve({
        participants: {
          ...participants,
          saving: participants.saving + unsaved.length,
          unsaved: [],
        },
      }).run(
        ...unsaved.map((conversation) =>
          saveParticipants(conversation, participantDraft(participants, conversation)),
        ),
      )
})
