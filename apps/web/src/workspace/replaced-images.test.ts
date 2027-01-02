import { expect, test } from 'bun:test'

import { AttachmentId } from '@harness/contracts/input-attachment'

import { imageAttachment } from '../../../../packages/agent-loop/src/attachment.fixture.ts'
import { addedImages, ImageKey } from './attachment-draft.ts'
import { submittedMentions, uploadedChipImage } from './image-chips.ts'
import { ChipTarget } from './message-draft.ts'
import { imageReplacements, replacedImage } from './replaced-images.ts'
import { blankDraft } from './thread-draft.ts'

const key = ImageKey.make('chart')
const original = new File(['original'], 'chart.png', { type: 'image/png' })
const marked = new File(['marked'], 'chart.png', { type: 'image/png' })
const before = { ...imageAttachment, name: 'chart.png' }
const after = { ...before, id: AttachmentId.make('b'.repeat(64)) }

const message = {
  text: 'See chart.png now',
  mentions: [{ start: 4, end: 13, target: ChipTarget.Image({ key, file: original }) }],
}

const uploading = { ...addedImages(blankDraft, [{ key, file: original }]).draft, message }
const uploaded = uploadedChipImage(uploading, key, before)

test('a marked image takes the place, the key and the chip of the original', () => {
  const replaced = replacedImage({ ...uploaded, error: 'Unavailable' }, key, marked, after)

  expect(replaced.images).toEqual([{ _tag: 'Uploaded', key, file: marked, attachment: after }])

  expect(replaced.images[0]?.file).toBe(marked)

  expect(replaced.message.text).toBe('See chart.png now')

  expect(replaced.error).toBeNull()

  expect(submittedMentions(replaced)).toEqual([
    { start: 4, end: 13, target: { _tag: 'Image', attachmentId: after.id } },
  ])
})

test('a draft that is sending, still uploading or without the image keeps its images', () => {
  const sending = { ...uploaded, sending: true }

  expect(replacedImage(sending, key, marked, after)).toBe(sending)

  expect(replacedImage(uploading, key, marked, after)).toBe(uploading)

  expect(replacedImage(blankDraft, key, marked, after)).toBe(blankDraft)
})

test('undo in the message returns the marked image even after its chip was deleted', () => {
  const images = imageReplacements(message)
  const [chip] = message.mentions
  const target = ChipTarget.Image({ key, file: marked })

  images.received({ ...message, mentions: [{ start: 4, end: 13, target }] })

  expect(chip && images.renewed(chip.target, true)).toBe(target)

  images.received({ text: 'See  now', mentions: [] })

  const renewed = chip && images.renewed(chip.target, true)

  expect(renewed?._tag === 'Image' && renewed.file).toBe(marked)

  expect(renewed?._tag === 'Image' && renewed.key).not.toBe(key)
})
