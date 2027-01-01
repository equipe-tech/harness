import type { ThreadId } from '@harness/contracts/ids'
import { Array as Arr, Effect, Hash, Record, Stream } from 'effect'
import { Command, Subscription } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { AppMessage } from './app-state.ts'
import { participantDraft } from './workspace/participants.ts'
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

type SettledSave = (saved: boolean) => typeof AppMessage.Type

const settledSave =
  (conversation: ThreadId): SettledSave =>
  (saved) =>
    AppMessage.SettledParticipantSave({ conversation, saved })

const storeParticipants = (
  record: Parameters<typeof SaveParticipantDraft.make>[0],
  settled: SettledSave,
) =>
  SaveParticipantDraft.make(record).pipe(
    Command.match({ onSuccess: () => settled(true), onFailure: () => settled(false) }),
  )

export const saveParticipants = (
  conversation: ThreadId,
  { text, target, form, outgoing }: ParticipantDraft,
  settled = settledSave(conversation),
) => storeParticipants({ conversation, text, target, form, outgoing }, settled)

export const erasedParticipantDraft = (conversation: ThreadId) =>
  AppDef.update(($) =>
    $.evolve({
      participants: (panel) => ({
        ...savingParticipantDraft(panel, conversation),
        watched: panel.watched?.conversation === conversation ? null : panel.watched,
        drafts: Record.remove(panel.drafts, conversation),
      }),
    }).run(
      storeParticipants(
        { conversation, text: '', target: null, form: null, outgoing: null, deleted: true },
        settledSave(conversation),
      ),
    ),
  )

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
