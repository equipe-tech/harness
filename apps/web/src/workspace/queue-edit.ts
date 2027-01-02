import { InputId } from '@harness/contracts/ids'
import { AttachmentId, InputAttachment } from '@harness/contracts/input-attachment'
import { ChangeQueuedMessage, QueueOutcome } from '@harness/contracts/message-queue'
import { hasInputContent, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Array as Arr, Equivalence, Record, Schema } from 'effect'

import {
  attachmentFailureCopy,
  attachmentIds,
  DraftImage,
  isUploading,
  PickedImage,
} from './attachment-draft.ts'
import { withoutTargets } from './demoted-chips.ts'
import { ChipTarget, MessageDraft, sameMessage } from './message-draft.ts'
import { sentChip } from './prompt-history.ts'
import type { QueuedMessage } from './queued-messages.ts'
import { blankDraft, ThreadDraft } from './thread-draft.ts'

const QueueEdit = Schema.Struct({
  item: InputId,
  version: Schema.NullOr(InputId),
  message: MessageDraft,
  attachments: Schema.Array(AttachmentId),
  held: ThreadDraft,
  save: Schema.NullOr(ChangeQueuedMessage),
})

export type QueueEdit = typeof QueueEdit.Type

const QueueNotice = Schema.Struct({ text: Schema.String, message: MessageDraft })

export const MessageQueues = Schema.Struct({
  edits: Schema.Record(Schema.String, QueueEdit),
  busy: Schema.Record(Schema.String, InputId),
  notices: Schema.Record(Schema.String, QueueNotice),
  expanded: Schema.Array(Schema.String),
})

export type MessageQueues = typeof MessageQueues.Type

export const initialQueues: MessageQueues = { edits: {}, busy: {}, notices: {}, expanded: [] }

export const LoadedImage = Schema.Struct({ ...PickedImage.fields, attachment: InputAttachment })

export const QueueResult = Schema.Union([QueueOutcome, WorkspaceError.fields.reason])

type QueueResult = typeof QueueResult.Type

const sameIds = Arr.makeEquivalence(Equivalence.String)

const editedEntry = (
  { text, mentions = [] }: QueuedMessage,
  images: ReadonlyArray<typeof LoadedImage.Type>,
  workers: ReadonlyArray<ThreadSummary>,
): MessageDraft => {
  const chips = mentions.flatMap((mention) => {
    const { target } = mention

    if (target._tag !== 'Image') {
      return sentChip(mention, workers)
    }

    const image = images.find(({ attachment }) => attachment.id === target.attachmentId)

    return image
      ? [{ ...mention, target: ChipTarget.Image({ key: image.key, file: image.file }) }]
      : []
  })

  const kept = withoutTargets({ text, mentions: chips }, (target) => typeof target === 'string')

  return {
    text: kept.text,
    mentions: kept.mentions.flatMap(({ start, end, target }) =>
      typeof target === 'string' ? [] : [{ start, end, target }],
    ),
  }
}

export const openedEdit = (
  entry: QueuedMessage,
  images: ReadonlyArray<typeof LoadedImage.Type>,
  workers: ReadonlyArray<ThreadSummary>,
  held: ThreadDraft,
) => {
  const message = editedEntry(entry, images, workers)

  return {
    edit: {
      item: entry.queue.item,
      version: entry.queue.version,
      message,
      attachments: images.map(({ attachment }) => attachment.id),
      held,
      save: null,
    } satisfies QueueEdit,
    draft: {
      ...blankDraft,
      side: held.side,
      message,
      images: images.map((image) => DraftImage.Uploaded(image)),
    },
  }
}

export const resolveEditExit = ({ message, attachments, held }: QueueEdit, draft: ThreadDraft) => {
  if (sameMessage(draft.message, message) && sameIds(attachmentIds(draft), attachments)) {
    return 'Clean'
  }

  return hasInputContent(held.message.text, held.images.length) ? 'Discarded' : 'Kept'
}

export const exitedDraft = (
  { held }: QueueEdit,
  { message, images }: ThreadDraft,
  exit: ReturnType<typeof resolveEditExit>,
): ThreadDraft => (exit === 'Kept' ? { ...held, message, images, recall: null } : held)

export const exitNotices = {
  Clean: undefined,
  Kept: 'The message left the queue before the edit was saved. Your edit is in the composer.',
  Discarded: 'The message left the queue before the edit was saved. Your edit was discarded.',
}

export const editBlock = (draft: ThreadDraft, asked: boolean, editing: boolean) => {
  if (asked) {
    return 'Answer the question to edit queued messages'
  }

  if (editing) {
    return 'Save or cancel the current edit to edit another message'
  }

  return draft.sending || draft.outbox !== null || draft.awaitingEcho !== null || isUploading(draft)
    ? 'Wait for the current message to be sent'
    : undefined
}

const resultCopy: Partial<Record<QueueResult, string>> = {
  ...attachmentFailureCopy,
  Gone: 'That message is no longer queued.',
  Edited: 'This message was changed in another window. Save again to replace that version.',
  QuestionOpen: 'Answer the question before sending a queued message.',
  ServerOutdated: 'Update the server to change queued messages.',
  Archived: 'Restore this thread before changing its queue.',
}

export const resultNotice = (result: QueueResult) =>
  result === 'Changed'
    ? undefined
    : (resultCopy[result] ?? 'Could not change the queued message. Try again.')

export const withQueueNotice = (
  notices: MessageQueues['notices'],
  id: string,
  text: string | undefined,
  message: MessageDraft,
) => (text === undefined ? Record.remove(notices, id) : { ...notices, [id]: { text, message } })

export const shownQueueNotice = (
  { notices }: MessageQueues,
  id: string,
  draft: ThreadDraft,
  otherwise: string | undefined,
) => {
  const notice = notices[id]

  return notice && sameMessage(notice.message, draft.message) ? notice.text : otherwise
}

export const ownDraft = (
  { edits }: MessageQueues,
  drafts: Readonly<Record<string, ThreadDraft>>,
  id: string,
) => edits[id]?.held ?? drafts[id] ?? blankDraft
