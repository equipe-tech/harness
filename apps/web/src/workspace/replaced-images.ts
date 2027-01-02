import type { InputAttachment } from '@harness/contracts/input-attachment'

import type { ImageKey } from './attachment-draft.ts'
import { DraftImage } from './attachment-draft.ts'
import { renewedChip, uploadedChipImage } from './image-chips.ts'
import { ChipTarget } from './message-draft.ts'
import type { MessageDraft } from './message-draft.ts'
import type { ThreadDraft } from './thread-draft.ts'

const isImage = ChipTarget.is('Image')

const isUploaded = DraftImage.is('Uploaded')

export const replacedImage = <
  D extends Pick<
    ThreadDraft,
    'message' | 'trigger' | 'images' | 'uploadErrors' | 'sending' | 'error'
  >,
>(
  draft: D,
  key: ImageKey,
  file: File,
  attachment: InputAttachment,
): D => {
  const editable = draft.images.some((image) => image.key === key && isUploaded(image))

  if (draft.sending || !editable) {
    return draft
  }

  const target = ChipTarget.Image({ key, file })

  const mentions = draft.message.mentions.map((chip) =>
    isImage(chip.target) && chip.target.key === key ? { ...chip, target } : chip,
  )

  return uploadedChipImage(
    {
      ...draft,
      message: { ...draft.message, mentions },
      images: draft.images.map((image) => (image.key === key ? { ...image, file } : image)),
    },
    key,
    attachment,
  )
}

export const openableImage = (
  { images, sending }: Pick<ThreadDraft, 'images' | 'sending'>,
  key: ImageKey | null,
) => {
  const image = images.find((candidate) => candidate.key === key)

  return {
    image: image === undefined ? null : { key: image.key, file: image.file },
    editable: image !== undefined && isUploaded(image) && !sending,
  }
}

const imageTargets = ({ mentions }: MessageDraft) =>
  mentions.flatMap(({ target }) => (isImage(target) ? [target] : []))

export const imageReplacements = (initial: MessageDraft) => {
  const replacements = new WeakMap<File, File>()
  let shown = imageTargets(initial)

  const latest = (file: File): File => {
    const next = replacements.get(file)

    return next === undefined ? file : latest(next)
  }

  return {
    received: (message: MessageDraft) => {
      const next = imageTargets(message)

      for (const { key, file } of shown) {
        const replaced = next.find((target) => target.key === key)

        if (replaced !== undefined && replaced.file !== file) {
          replacements.set(file, replaced.file)
        }
      }

      shown = next
    },
    renewed: (target: ChipTarget, acceptsImages: boolean) => {
      if (!isImage(target)) {
        return target
      }

      const file = latest(target.file)

      return (
        shown.find((current) => current.file === file) ??
        renewedChip(ChipTarget.Image({ key: target.key, file }), acceptsImages)
      )
    },
  }
}
