import { Array as Arr, Order, Schema } from 'effect'

import { ImageKey, PickedImages } from './attachment-draft.ts'
import type { PickedImage } from './attachment-draft.ts'
import type { Chip } from './chip-text.ts'
import { ChipTarget, MessageDraft } from './message-draft.ts'
import { SavedMessage } from './saved-drafts.ts'

export const StashPlace = Schema.Struct({
  project: Schema.NullOr(Schema.String),
  thread: Schema.NullOr(Schema.String),
})

export type StashPlace = typeof StashPlace.Type

export const StashContent = Schema.Struct({
  message: MessageDraft,
  images: PickedImages,
  place: StashPlace,
})

export type StashContent = typeof StashContent.Type

export const StashedDraft = Schema.Struct({
  id: Schema.NonEmptyString,
  savedAt: Schema.Int,
  ...StashContent.fields,
})

export type StashedDraft = typeof StashedDraft.Type

export const StoredStash = Schema.Struct({
  savedAt: Schema.Int,
  message: SavedMessage,
  place: StashPlace,
  images: Schema.Array(
    Schema.Struct({
      key: ImageKey,
      name: Schema.String,
      type: Schema.String,
      bytes: Schema.Uint8ArrayFromBase64,
    }),
  ),
  chips: Schema.Array(Schema.Struct({ start: Schema.Int, end: Schema.Int, image: ImageKey })),
})

type StoredStash = typeof StoredStash.Type

const isImage = ChipTarget.is('Image')

const inTextOrder = Order.mapInput(Order.Number, ({ start }: Chip<unknown>) => start)

export const storedStash = (
  { savedAt, message, place }: Omit<StashedDraft, 'id'>,
  images: StoredStash['images'],
): StoredStash => ({
  savedAt,
  place,
  images,
  message: {
    text: message.text,
    mentions: message.mentions.flatMap(({ target, ...range }) =>
      isImage(target) ? [] : [{ ...range, target }],
    ),
  },
  chips: message.mentions.flatMap(({ target, ...range }) =>
    isImage(target) ? [{ ...range, image: target.key }] : [],
  ),
})

const withFiles = (message: MessageDraft, images: ReadonlyArray<PickedImage>): MessageDraft => {
  const files = new Map(images.map((image) => [image.key, image]))

  return {
    ...message,
    mentions: message.mentions.map((chip) => {
      const image = isImage(chip.target) ? files.get(chip.target.key) : undefined

      return image === undefined ? chip : { ...chip, target: ChipTarget.Image(image) }
    }),
  }
}

export const withStashedFiles = (
  content: StashContent,
  images: ReadonlyArray<PickedImage>,
): StashContent => ({ ...content, images, message: withFiles(content.message, images) })

export const openedStash = (
  id: string,
  { savedAt, message, place, images: stored, chips }: StoredStash,
): StashedDraft => {
  const images = stored.map(({ key, name, type, bytes }) => ({
    key,
    file: new File([new Uint8Array(bytes)], name, { type }),
  }))

  const files = new Map(images.map((image) => [image.key, image]))

  const pictured = chips.flatMap(({ image, ...range }) => {
    const found = files.get(image)

    return found === undefined ? [] : [{ ...range, target: ChipTarget.Image(found) }]
  })

  return {
    id,
    savedAt,
    place,
    images,
    message: {
      text: message.text,
      mentions: Arr.sort([...message.mentions, ...pictured], inTextOrder),
    },
  }
}

const textEnd = ({ text, mentions }: MessageDraft) =>
  Math.max(text.trimEnd().length, mentions.at(-1)?.end ?? 0)

export const trimmedMessage = (message: MessageDraft): MessageDraft => ({
  ...message,
  text: message.text.slice(0, textEnd(message)),
})

export const joinedMessage = (current: MessageDraft, restored: MessageDraft): MessageDraft => {
  if (restored.text === '') {
    return current
  }

  if (current.text.trim() === '') {
    return restored
  }

  const kept = trimmedMessage(current)
  const before = `${kept.text}\n\n`

  return {
    text: before + restored.text,
    mentions: [
      ...kept.mentions,
      ...restored.mentions.map(({ start, end, target }) => ({
        start: start + before.length,
        end: end + before.length,
        target,
      })),
    ],
  }
}

const snippetLength = 90

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

export const stashSnippet = ({ message, images }: StashContent) => {
  const text = message.text.trim().replaceAll(/\s+/gu, ' ')

  if (text === '') {
    return images.length === 1 ? '(1 image)' : `(${images.length} images)`
  }

  if (text.length <= snippetLength) {
    return text
  }

  const end = graphemes.segment(text).containing(snippetLength)?.index ?? snippetLength

  return `${text.slice(0, end).trimEnd()}…`
}
