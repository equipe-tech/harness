import { ReplacedInput } from '@harness/contracts/thread-edit'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { attachmentDraftFields } from './attachment-draft.ts'
import { MessageDraft } from './message-draft.ts'
import { isUserMessage } from './turns.ts'

export const DraftEdit = Schema.Struct({
  replaces: ReplacedInput,
  aside: Schema.Struct({ message: MessageDraft, ...attachmentDraftFields }),
})

export type DraftEdit = typeof DraftEdit.Type

type Entry = ThreadDetail['timeline'][number]

export const editableMessage = (entry: Entry) =>
  isUserMessage(entry) && !entry.queued && !entry.joined && entry.inputId !== undefined

export const editTarget = (
  timeline: ThreadDetail['timeline'],
  inputId: ReplacedInput['inputId'],
) => {
  const entry = timeline.find((other) => isUserMessage(other) && other.inputId === inputId)
  const latest = timeline.findLast((other) => isUserMessage(other) && !other.queued)

  return entry &&
    isUserMessage(entry) &&
    editableMessage(entry) &&
    latest &&
    isUserMessage(latest) &&
    latest.inputId !== undefined
    ? { entry, replaces: { inputId, latest: latest.inputId } }
    : undefined
}
