import { expect, test } from 'bun:test'

import { AttachmentId } from '@harness/contracts/input-attachment'

import { imageAttachment } from '../../../../packages/agent-loop/src/attachment.fixture.ts'
import {
  addedImages,
  failedImage,
  ImageKey,
  removedImage,
  restoredImage,
  uploadedImage,
  uploadFailureText,
} from './attachment-draft.ts'
import { caretAt } from './chip-text.ts'
import { Trigger, withoutTriggerText } from './composer-trigger.ts'
import {
  editedChips,
  insertedImages,
  renewedChip,
  submittedMentions,
  unchippedCount,
  uploadedChipImage,
  withChipsOfImages,
} from './image-chips.ts'
import { ChipTarget } from './message-draft.ts'
import { blankDraft } from './thread-draft.ts'

const picked = (key: string) => ({
  key: ImageKey.make(key),
  file: new File(['image'], `${key}.png`, { type: 'image/png' }),
})

const chart = picked('chart')

test('renews a returning image chip only where images are accepted, and keeps other chips', () => {
  const file = ChipTarget.File({ path: 'src/app.ts' })
  const image = ChipTarget.Image(chart)
  const renewed = renewedChip(image, true)

  expect([renewedChip(file, false), renewedChip(file, true), renewedChip(image, false)]).toEqual([
    file,
    file,
    undefined,
  ])

  expect([renewed?._tag, renewed !== undefined && renewed !== image]).toEqual(['Image', true])
})

const withChart = {
  text: 'Compare chart.png now',
  mentions: [{ start: 8, end: 17, target: ChipTarget.Image(chart) }],
}

const keys = (draft: { readonly images: ReadonlyArray<{ readonly key: ImageKey }> }) =>
  draft.images.map(({ key }) => key)

test('uploads the image of a chip that enters the text and keeps a thumbnail added by button', () => {
  const button = addedImages(blankDraft, [picked('button')]).draft

  const { draft, uploads } = editedChips(button, withChart)

  expect(uploads).toEqual([chart])
  expect(keys(draft)).toEqual([ImageKey.make('button'), chart.key])
  expect(draft.message).toBe(withChart)

  const typed = editedChips(draft, { ...withChart, text: `${withChart.text}!` })

  expect(typed.uploads).toEqual([])
  expect(keys(typed.draft)).toEqual([ImageKey.make('button'), chart.key])
})

test('an undone deletion of a restored image brings its attachment back without an upload', () => {
  const { attachment, file, key } = restoredImage({ ...imageAttachment, name: 'chart.png' })
  const target = ChipTarget.Image({ key, file, attachment })
  const renewed = renewedChip(target, true) ?? target
  const undone = { ...withChart, mentions: [{ start: 8, end: 17, target: renewed }] }

  const alone = editedChips(blankDraft, undone)
  const button = uploadedImage(addedImages(blankDraft, [chart]).draft, chart.key, attachment)
  const beside = editedChips(button, undone)

  expect(renewed).not.toMatchObject({ key })

  expect(alone).toMatchObject({
    uploads: [],
    draft: { message: undone, images: [{ _tag: 'Uploaded', attachment }] },
  })

  expect(beside.uploads).toEqual([])
  expect(keys(beside.draft)).toEqual([chart.key])
  expect(submittedMentions(beside.draft)).toHaveLength(1)
})

test('removes the image of a chip deleted from the text', () => {
  const { draft } = editedChips(blankDraft, withChart)

  const deleted = editedChips(draft, { text: 'Compare  now', mentions: [] })

  expect(keys(deleted.draft)).toEqual([])
  expect(deleted.uploads).toEqual([])
})

test('removes the chip of a thumbnail the user removes, with its label', () => {
  const { draft } = editedChips(blankDraft, withChart)

  expect(withChipsOfImages(removedImage(draft, chart.key)).message).toEqual({
    text: 'Compare  now',
    mentions: [],
  })

  expect(withChipsOfImages(draft)).toBe(draft)
})

test('moves an open command trigger after the chip of a failed upload', () => {
  const { draft } = editedChips(blankDraft, {
    text: 'chart.png /mo next /model',
    mentions: [{ start: 0, end: 9, target: ChipTarget.Image(chart) }],
  })

  const open = Trigger.Open({ character: '/', start: 10, query: 'mo', active: null })

  const failed = withChipsOfImages(
    failedImage({ ...draft, trigger: open }, chart.key, 'Unavailable'),
  )

  expect(failed.trigger).toEqual({ ...open, start: 1 })

  expect(
    failed.trigger._tag === 'Open' && withoutTriggerText(failed.message, failed.trigger),
  ).toEqual({
    text: '  next /model',
    mentions: [],
  })
})

test('keeps no chip for an image the draft rejects', () => {
  const full = addedImages(blankDraft, ['a', 'b', 'c', 'd'].map(picked)).draft

  const { draft, uploads } = editedChips(full, withChart)

  expect(uploads).toEqual([])
  expect(draft.message).toEqual({ text: 'Compare  now', mentions: [] })
  expect(draft.uploadErrors).toEqual(['TooManyAttachments'])
})

test('keeps the replaced text when the draft rejects every image pasted over it', () => {
  const full = addedImages(blankDraft, ['a', 'b', 'c', 'd'].map(picked)).draft
  const written = editedChips(full, { text: 'Compare the old chart now', mentions: [] }).draft

  const { draft, uploads } = editedChips(written, withChart)

  expect(uploads).toEqual([])
  expect(draft.message).toEqual({ text: 'Compare the old chart now', mentions: [] })
  expect(keys(draft)).toEqual(['a', 'b', 'c', 'd'].map((key) => ImageKey.make(key)))
  expect(draft.uploadErrors).toEqual(['TooManyAttachments'])
})

test('links a pasted chip to the thumbnail whose upload it duplicates', () => {
  const named = { ...imageAttachment, name: 'chart.png' }
  const button = ImageKey.make('button')

  const attached = uploadedChipImage(
    addedImages(blankDraft, [picked('button')]).draft,
    button,
    named,
  )

  const ready = uploadedChipImage(editedChips(attached, withChart).draft, chart.key, named)

  expect(keys(ready)).toEqual([button])

  expect(submittedMentions(ready)).toEqual([
    { start: 8, end: 17, target: { _tag: 'Image', attachmentId: named.id } },
  ])
})

test('sends each uploaded chip as a mention whose label matches its attachment', () => {
  const named = { ...imageAttachment, name: 'chart.png' }
  const renamed = { ...imageAttachment, id: AttachmentId.make('b'.repeat(64)), name: 'renamed.png' }
  const other = picked('other')

  const message = {
    text: 'chart.png other.png',
    mentions: [
      { start: 0, end: 9, target: ChipTarget.Image(chart) },
      { start: 10, end: 19, target: ChipTarget.Image(other) },
    ],
  }

  const { draft } = editedChips(blankDraft, message)

  expect(submittedMentions(draft)).toEqual([])

  const ready = uploadedImage(uploadedImage(draft, chart.key, named), other.key, renamed)

  expect(submittedMentions(ready)).toEqual([
    { start: 0, end: 9, target: { _tag: 'Image', attachmentId: named.id } },
  ])
})

test('only previews and uploads validated files within the remaining attachment slots', () => {
  const draft = addedImages(blankDraft, [picked('picker'), chart, picked('third')]).draft
  const current = { ...draft, message: withChart }

  const { edited, rejected } = insertedImages(
    withChart,
    caretAt(0),
    [
      new File(['text'], 'notes.txt', { type: 'text/plain' }),
      new File([new Uint8Array(5_242_881)], 'huge.png', { type: 'image/png' }),
      picked('ok').file,
      picked('extra').file,
    ],
    unchippedCount(withChart, current.images),
  )

  expect(edited.value.text).toBe('ok.png Compare chart.png now')
  expect(rejected).toEqual(['InvalidAttachmentType', 'AttachmentTooLarge', 'TooManyAttachments'])

  const result = editedChips(current, edited.value, rejected)

  expect(result.uploads.map(({ file }) => file.name)).toEqual(['ok.png'])

  expect(uploadFailureText(result.draft.uploadErrors)).toBe(
    'Attach a PNG, JPEG, GIF, or WebP image. An image exceeds the attachment size limit. Remove an attachment before adding more images.',
  )
})

test('reports an image that cannot fit even when no edit reaches the field', () => {
  const message = { text: 'x'.repeat(9999), mentions: [] }
  const { edited, rejected } = insertedImages(message, caretAt(9999), [picked('shot').file], 0)
  const result = editedChips({ ...blankDraft, message }, edited.value, rejected)

  expect(edited.value).toBe(message)
  expect(result.uploads).toEqual([])

  expect(uploadFailureText(result.draft.uploadErrors)).toBe(
    'An image name did not fit. Shorten the message or use the attachment picker.',
  )
})

test('a name that cannot fit does not consume the final slot or hide a later shorter name', () => {
  const message = { text: 'x'.repeat(9993), mentions: [] }

  const { edited, rejected } = insertedImages(
    message,
    caretAt(9993),
    [picked('too-long').file, picked('a').file],
    3,
  )

  expect(edited.value.text.slice(9993)).toBe(' a.png ')
  expect(rejected).toEqual(['ImageNameTooLong'])
})
