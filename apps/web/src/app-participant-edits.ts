import type { ThreadId } from '@harness/contracts/ids'
import { Array as Arr } from 'effect'

import { AppDef } from './app-definition.ts'
import type { AppUpdate } from './app-definition.ts'
import {
  saveParticipants,
  savingParticipantDraft,
  withParticipantDraft,
} from './app-participant-drafts.ts'
import { participantScope } from './app-participant-watch.ts'
import { finishDraftFlush } from './app-saved-drafts.ts'
import type { AppMessage } from './app-state.ts'
import { participantDraft } from './workspace/participants.ts'
import type { ParticipantDraft } from './workspace/participants.ts'

export const scopeOf = ({ model, queries }: AppUpdate, conversation: ThreadId) =>
  participantScope(model, queries.workspace, conversation)

export const draftOf = ({ model }: AppUpdate, conversation: ThreadId) =>
  participantDraft(model.participants, conversation)

export const edited = ($: AppUpdate, conversation: ThreadId, draft: ParticipantDraft) =>
  $.evolve({
    participants: (panel) => ({
      ...withParticipantDraft(panel, conversation, draft),
      unsaved: Arr.union(panel.unsaved, [conversation]),
    }),
  })

export const saved = (
  $: AppUpdate,
  conversation: ThreadId,
  draft: ParticipantDraft,
  settled?: (saved: boolean) => typeof AppMessage.Type,
) =>
  $.evolve({
    participants: (panel) =>
      savingParticipantDraft(withParticipantDraft(panel, conversation, draft), conversation),
  }).run(saveParticipants(conversation, draft, settled))

export const settledSave = (conversation: ThreadId, success: boolean) =>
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
