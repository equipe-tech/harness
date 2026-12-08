import { mentionsFit } from '@harness/contracts/mention'
import type { Mention } from '@harness/contracts/mention'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'

import { addedImages, removedImage } from './attachment-draft.ts'
import type { DraftImage, PickedImage } from './attachment-draft.ts'
import { withoutChips } from './chip-text.ts'
import { ChipTarget } from './message-draft.ts'
import type { MessageDraft } from './message-draft.ts'

type ChipDraft = {
  readonly message: MessageDraft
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

  return message === draft.message ? draft : { ...draft, message }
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

  return { draft: withChipsOfImages(added), uploads }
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
