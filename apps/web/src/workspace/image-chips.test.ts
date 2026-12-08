import { expect, test } from 'bun:test'

import { AttachmentId } from '@harness/contracts/input-attachment'

import { imageAttachment } from '../../../../packages/agent-loop/src/attachment.fixture.ts'
import { addedImages, ImageKey, removedImage, uploadedImage } from './attachment-draft.ts'
import { editedChips, submittedMentions, withChipsOfImages } from './image-chips.ts'
import { ChipTarget } from './message-draft.ts'
import { blankDraft } from './thread-draft.ts'

const picked = (key: string) => ({
  key: ImageKey.make(key),
  file: new File(['image'], `${key}.png`, { type: 'image/png' }),
})

const chart = picked('chart')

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

test('keeps no chip for an image the draft rejects', () => {
  const full = addedImages(blankDraft, ['a', 'b', 'c', 'd'].map(picked)).draft

  const { draft, uploads } = editedChips(full, withChart)

  expect(uploads).toEqual([])
  expect(draft.message).toEqual({ text: 'Compare  now', mentions: [] })
  expect(draft.uploadErrors).toEqual(['TooManyAttachments'])
})

test('sends each uploaded chip as a mention whose label matches its attachment', () => {
  const named = { ...imageAttachment, name: 'chart.png' }
  const renamed = { ...imageAttachment, id: AttachmentId.make('b'.repeat(64)), name: 'other.png' }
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

  const ready = uploadedImage(uploadedImage(draft, chart.key, named), other.key, {
    ...renamed,
    name: 'renamed.png',
  })

  expect(submittedMentions(ready)).toEqual([
    { start: 0, end: 9, target: { _tag: 'Image', attachmentId: named.id } },
  ])
})

test('sends a file chip as a file mention and leaves the images to the image chips', () => {
  const message = {
    text: 'Read @src/quote.ts and chart.png',
    mentions: [
      { start: 5, end: 18, target: ChipTarget.File({ path: 'src/quote.ts' }) },
      { start: 23, end: 32, target: ChipTarget.Image(chart) },
    ],
  }

  const { draft, uploads } = editedChips(blankDraft, message)

  expect([uploads, keys(draft), withChipsOfImages(draft).message]).toEqual([
    [chart],
    [chart.key],
    message,
  ])

  expect(submittedMentions(draft)).toEqual([
    { start: 5, end: 18, target: { _tag: 'File', path: 'src/quote.ts' } },
  ])
})

test('sends a skill chip by name and source without a path', () => {
  const message = {
    text: 'Run /testing now',
    mentions: [
      { start: 4, end: 12, target: ChipTarget.Skill({ name: 'testing', source: 'Project' }) },
    ],
  }

  expect(submittedMentions({ ...blankDraft, message })).toEqual([
    { start: 4, end: 12, target: { _tag: 'Skill', name: 'testing', source: 'Project' } },
  ])
})
