import { ThreadId } from '@harness/contracts/ids'
import { attachmentCountLimit } from '@harness/contracts/input-attachment'
import { threadInputLength } from '@harness/contracts/workspace-rpc'
import { Equal, Schema } from 'effect'
import { UiSchema } from 'effect/ui'

import { isUploading } from './attachment-draft.ts'
import type { DraftImage } from './attachment-draft.ts'
import { StashEntries, StashFailure, stashLimit } from './change-stash.ts'
import type { MessageDraft } from './message-draft.ts'
import { joinedMessage, StashContent, StashedDraft } from './stashed-draft.ts'

export const StashOwner = UiSchema.TaggedEnum({
  Thread: { id: ThreadId },
  Chat: { project: Schema.NullOr(Schema.String), group: Schema.NullOr(Schema.String) },
})

export type StashOwner = typeof StashOwner.Type

export type ChatOwner = Extract<StashOwner, { readonly _tag: 'Chat' }>

export const chatStashOwner = ({
  chatGroup,
  chatProject,
}: {
  readonly chatGroup: string | null
  readonly chatProject: string | null
}): ChatOwner =>
  StashOwner.Chat(
    chatGroup === null || chatProject === null
      ? { group: null, project: null }
      : { group: chatGroup, project: chatProject },
  )

const StashRefusal = Schema.Union([
  StashFailure,
  Schema.Literals([
    'Uploading',
    'Queued',
    'TooManyImages',
    'TooLong',
    'OtherProject',
    'OtherThread',
    'Gone',
    'NotRemoved',
    'Unlinked',
  ]),
])

export type StashRefusal = typeof StashRefusal.Type

const StashNotice = Schema.Struct({
  owner: StashOwner,
  reason: StashRefusal,
  sequence: Schema.Natural,
})

export const StashPanel = Schema.Struct({
  entries: StashEntries,
  open: Schema.NullOr(StashOwner),
  busy: Schema.Array(StashOwner),
  stashed: Schema.Natural,
  notices: Schema.Natural,
  notice: Schema.NullOr(StashNotice),
})

export type StashPanel = typeof StashPanel.Type

export const emptyStash: StashPanel = {
  entries: [],
  open: null,
  busy: [],
  stashed: 0,
  notices: 0,
  notice: null,
}

export const stashMessages = {
  RequestedStash: { owner: StashOwner, repeated: Schema.Boolean },
  ToggledStash: { owner: StashOwner },
  ClosedStash: {},
  PickedStashedDraft: { owner: StashOwner, id: Schema.NonEmptyString },
  DeletedStashedDraft: { owner: StashOwner, id: Schema.NonEmptyString },
  ChangedStashStorage: {},
  LoadedStash: { entries: StashEntries },
  SavedStash: { owner: StashOwner, content: StashContent, entries: StashEntries },
  TookStashedDraft: {
    owner: StashOwner,
    entries: StashEntries,
    taken: Schema.NullOr(StashedDraft),
    unlinked: Schema.Boolean,
  },
  RefusedStash: { owner: StashOwner, reason: StashRefusal },
  ExpiredStashNotice: { sequence: Schema.Natural },
}

const noticeCopy: Record<StashRefusal, string> = {
  Unsaved:
    'Could not stash this draft. Free up browser storage or allow site data, then try again.',
  Full: `The stash holds ${stashLimit} drafts. Restore or delete one to make room.`,
  ImageTooLarge: 'An image is too large to stash. Remove it and try again.',
  ImageUnreadable: 'An image could not be read. Remove it and try again.',
  Uploading: 'Wait for the images to upload before stashing this draft.',
  Queued: 'Cancel the pending message first.',
  TooManyImages: `A message holds ${attachmentCountLimit} images. Remove some before restoring this draft.`,
  TooLong: `Together the drafts exceed ${threadInputLength.toLocaleString('en-US')} characters. Stash or shorten the current one first.`,
  OtherProject: 'This draft mentions items of another project. Restore it there.',
  OtherThread: 'This draft mentions workers of another thread. Restore it there.',
  Gone: 'This draft was already restored or deleted.',
  NotRemoved: 'Could not update the stash. Try again.',
  Unlinked: 'Some mentions are no longer available and are now plain text.',
}

export const isStashBusy = ({ busy }: StashPanel, owner: StashOwner) =>
  busy.some((other) => Equal.equals(other, owner))

export const isStashOpen = ({ open }: StashPanel, owner: StashOwner) => Equal.equals(open, owner)

export const stashNotice = ({ notice }: StashPanel, owner: StashOwner) =>
  notice !== null && Equal.equals(notice.owner, owner) ? noticeCopy[notice.reason] : undefined

export const startedStash = (stash: StashPanel, owner: StashOwner): StashPanel => ({
  ...stash,
  notice: null,
  busy: [...stash.busy, owner],
})

export const settledStash = (stash: StashPanel, owner: StashOwner): StashPanel => ({
  ...stash,
  busy: stash.busy.filter((other) => !Equal.equals(other, owner)),
})

export const refusedStash = (
  stash: StashPanel,
  owner: StashOwner,
  reason: StashRefusal,
): StashPanel => {
  const notices = stash.notices + 1

  return {
    ...settledStash(stash, owner),
    notices,
    notice: { owner, reason, sequence: notices },
  }
}

export const loadedStash = (stash: StashPanel, entries: StashPanel['entries']): StashPanel => ({
  ...stash,
  entries,
  open: entries.length === 0 && stash.entries.length > 0 ? null : stash.open,
})

type ComposerContent = {
  readonly message: MessageDraft
  readonly images: ReadonlyArray<DraftImage>
}

export const holdsDraft = ({ message, images }: ComposerContent) =>
  message.text.trim() !== '' || images.length > 0

export const stashRefusal = (draft: ComposerContent & { readonly outbox?: unknown }) => {
  if (isUploading(draft)) {
    return 'Uploading'
  }

  return draft.outbox ? 'Queued' : undefined
}

export const restoreRefusal = (current: ComposerContent, stashed: StashContent) => {
  if (current.images.length + stashed.images.length > attachmentCountLimit) {
    return 'TooManyImages'
  }

  return joinedMessage(current.message, stashed.message).text.length > threadInputLength
    ? 'TooLong'
    : undefined
}
