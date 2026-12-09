import type { InputAttachment } from '@harness/contracts/input-attachment'
import { mentionsFit } from '@harness/contracts/mention'
import type { Mention } from '@harness/contracts/mention'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'

import { addedImages, removedImage, uploadedImage } from './attachment-draft.ts'
import type { DraftImage, ImageKey, PickedImage } from './attachment-draft.ts'
import { editBetween, withoutChips } from './chip-text.ts'
import { movedTrigger } from './composer-trigger.ts'
import type { Trigger } from './composer-trigger.ts'
import { ChipTarget } from './message-draft.ts'
import type { MessageDraft } from './message-draft.ts'

type ChipDraft = {
  readonly message: MessageDraft
  readonly trigger: Trigger
  readonly images: ReadonlyArray<DraftImage>
  readonly uploadErrors: ReadonlyArray<WorkspaceError['reason']>
  readonly sending: boolean
  readonly error: WorkspaceError['reason'] | null
}

const isImage = ChipTarget.is('Image')

const imageTargets = (message: MessageDraft) =>
  message.mentions.flatMap(({ target }) => (isImage(target) ? [target] : []))

const chipKeys = (message: MessageDraft) => imageTargets(message).map(({ key }) => key)

export const withChipsOfImages = <D extends ChipDraft>(draft: D): D => {
  const kept = new Set(draft.images.map(({ key }) => key))
  const message = withoutChips(draft.message, (target) => isImage(target) && !kept.has(target.key))

  return message === draft.message
    ? draft
    : { ...draft, message, trigger: movedTrigger(draft.trigger, draft.message, message) }
}

export const editedChips = <D extends ChipDraft>(draft: D, message: MessageDraft) => {
  const kept = new Set(chipKeys(message))

  const trimmed = chipKeys(draft.message)
    .filter((key) => !kept.has(key))
    .reduce(removedImage, { ...draft, message, error: null })

  const present = new Set(trimmed.images.map(({ key }) => key))

  const arrived: ReadonlyArray<PickedImage> = imageTargets(message)
    .filter(({ key }) => !present.has(key))
    .map(({ key, file }) => ({ key, file }))

  const { draft: added, uploads } = addedImages(trimmed, arrived)
  const { insert } = editBetween(draft.message, message)

  const onlyRejected =
    arrived.length > 0 &&
    uploads.length === 0 &&
    withoutChips(insert, () => true).text.trim() === ''

  const attempted = arrived.length > 0

  return onlyRejected
    ? { draft: { ...draft, uploadErrors: added.uploadErrors }, uploads, attempted }
    : { draft: withChipsOfImages(added), uploads, attempted }
}

export const uploadedChipImage = <D extends ChipDraft>(
  draft: D,
  key: ImageKey,
  attachment: InputAttachment,
): D => {
  const uploaded = uploadedImage(draft, key, attachment)

  const kept = uploaded.images.find(
    (image) => image._tag === 'Uploaded' && image.attachment.id === attachment.id,
  )

  if (
    kept === undefined ||
    kept.key === key ||
    !uploaded.message.mentions.some((chip) => isImage(chip.target) && chip.target.key === key)
  ) {
    return uploaded
  }

  const target = ChipTarget.Image({ key: kept.key, file: kept.file })

  const mentions = uploaded.message.mentions.map((chip) =>
    isImage(chip.target) && chip.target.key === key ? { ...chip, target } : chip,
  )

  return { ...uploaded, message: { ...uploaded.message, mentions } }
}

export const submittedMentions = (draft: Pick<ChipDraft, 'message' | 'images'>) => {
  const { text } = draft.message

  const uploaded = new Map(
    draft.images.flatMap((image) =>
      image._tag === 'Uploaded' ? [[image.key, image.attachment] as const] : [],
    ),
  )

  return draft.message.mentions.flatMap(({ start, end, target }): ReadonlyArray<Mention> => {
    if (target._tag === 'File') {
      const mention: Mention = { start, end, target: { _tag: 'File', path: target.path } }

      return mentionsFit(text, [mention], []) ? [mention] : []
    }

    if (target._tag === 'Worker') {
      const mention: Mention = { start, end, target: { _tag: 'Worker', thread: target.thread } }

      return mentionsFit(text, [mention], []) ? [mention] : []
    }

    const attachment = uploaded.get(target.key)

    if (attachment === undefined) {
      return []
    }

    const mention: Mention = { start, end, target: { _tag: 'Image', attachmentId: attachment.id } }

    return mentionsFit(text, [mention], [attachment]) ? [mention] : []
  })
}
