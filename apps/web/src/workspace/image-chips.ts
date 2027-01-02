import type { InputAttachment } from '@harness/contracts/input-attachment'
import { mentionsFit } from '@harness/contracts/mention'
import type { SubmittedMention } from '@harness/contracts/mention'

import {
  addedImages,
  ImageKey,
  imageRejection,
  pickedImages,
  removedImage,
  uploadedImage,
} from './attachment-draft.ts'
import type { DraftImage, FileRejection, PickedImage } from './attachment-draft.ts'
import { editBetween, insertedChips, withoutChips } from './chip-text.ts'
import type { ChipLabel, TextRange } from './chip-text.ts'
import { movedTrigger } from './composer-trigger.ts'
import { ChipTarget } from './message-draft.ts'
import type { MessageDraft } from './message-draft.ts'
import type { ThreadDraft } from './thread-draft.ts'

type ChipDraft = Pick<
  ThreadDraft,
  'message' | 'trigger' | 'images' | 'uploadErrors' | 'sending' | 'error'
>

const isImage = ChipTarget.is('Image')

export const renewedChip = (target: ChipTarget, acceptsImages: boolean) => {
  if (!isImage(target)) {
    return target
  }

  return acceptsImages
    ? ChipTarget.Image({ key: ImageKey.make(crypto.randomUUID()), file: target.file })
    : undefined
}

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

export const unchippedCount = (message: MessageDraft, images: ReadonlyArray<DraftImage> = []) =>
  images.filter(
    ({ key }) => !message.mentions.some(({ target }) => isImage(target) && target.key === key),
  ).length

export const insertedImages = (
  message: MessageDraft,
  at: TextRange,
  files: ReadonlyArray<File>,
  unchipped: number,
) => {
  const kept = message.mentions.filter(({ start, end }) => end <= at.start || start >= at.end)
  const count = unchipped + new Set(chipKeys({ ...message, mentions: kept })).size
  const rejected: Array<FileRejection> = []
  const chips: Array<ChipLabel<ChipTarget>> = []
  let edited = { value: message, caret: at.end }

  for (const image of pickedImages(files)) {
    const reason = imageRejection(image.file, count + chips.length)

    if (reason !== undefined) {
      rejected.push(reason)

      continue
    }

    const chip = { label: image.file.name, target: ChipTarget.Image(image) }
    const next = insertedChips(message, at, [...chips, chip])

    if (next.value.mentions.some(({ target }) => target === chip.target)) {
      chips.push(chip)

      edited = next
    } else {
      rejected.push('ImageNameTooLong')
    }
  }

  return { edited, rejected }
}

export const editedChips = <D extends ChipDraft>(
  draft: D,
  message: MessageDraft,
  rejected: ReadonlyArray<FileRejection> = [],
) => {
  const kept = new Set(chipKeys(message))
  const cut = rejected.filter((reason) => reason === 'TextTooLong')
  const refused = rejected.filter((reason) => reason !== 'TextTooLong')
  const errors = draft.uploadErrors.filter((reason) => reason !== 'TextTooLong')

  const noticed = (edited: D): D => ({
    ...edited,
    uploadErrors: [...edited.uploadErrors, ...cut],
  })

  const trimmed = chipKeys(draft.message)
    .filter((key) => !kept.has(key))
    .reduce(removedImage, { ...draft, message, error: null, uploadErrors: errors })

  const present = new Set(trimmed.images.map(({ key }) => key))

  const arrived: ReadonlyArray<PickedImage> = imageTargets(message)
    .filter(({ key }) => !present.has(key))
    .map(({ key, file }) => ({ key, file }))

  const { draft: added, uploads } = addedImages(trimmed, arrived, refused)
  const { insert } = editBetween(draft.message, message)

  const attempted = arrived.length > 0 || refused.length > 0

  const onlyRejected =
    attempted && uploads.length === 0 && withoutChips(insert, () => true).text.trim() === ''

  return onlyRejected
    ? { draft: { ...draft, uploadErrors: added.uploadErrors }, uploads, attempted }
    : { draft: noticed(withChipsOfImages(added)), uploads, attempted }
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

  return draft.message.mentions.flatMap(
    ({ start, end, target }): ReadonlyArray<SubmittedMention> => {
      const attachment = isImage(target) ? uploaded.get(target.key) : undefined

      const submitted: SubmittedMention['target'] | undefined = ChipTarget.match(target, {
        Image: () => attachment && { _tag: 'Image' as const, attachmentId: attachment.id },
        File: ({ path }) => ({ _tag: 'File' as const, path }),
        Worker: ({ thread }) => ({ _tag: 'Worker' as const, thread }),
        Thread: ({ thread }) => ({ _tag: 'Thread' as const, thread }),
        Group: ({ group }) => ({ _tag: 'Group' as const, group }),
        Citation: ({ citation }) => ({ _tag: 'Citation' as const, citation }),
        FileCitation: ({ citation }) => ({ _tag: 'FileCitation' as const, citation }),
        TerminalCitation: ({ citation }) => ({ _tag: 'TerminalCitation' as const, citation }),
        Skill: ({ name, source }) => ({ _tag: 'Skill' as const, name, source }),
      })

      if (submitted === undefined) {
        return []
      }

      const mention = { start, end, target: submitted }

      return mentionsFit(text, [mention], attachment === undefined ? [] : [attachment])
        ? [mention]
        : []
    },
  )
}
