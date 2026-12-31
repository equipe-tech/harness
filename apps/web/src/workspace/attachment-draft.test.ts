import { expect, test } from 'bun:test'

import { namedImage } from '../../../../packages/agent-loop/src/attachment.fixture.ts'
import {
  addedImages,
  attachmentIds,
  failedImage,
  ImageKey,
  removedImage,
  uploadedImage,
  uploadFailureText,
} from './attachment-draft.ts'
import { blankDraft } from './thread-draft.ts'

const picked = (key: string, content: BlobPart = 'image') => ({
  key: ImageKey.make(key),
  file: new File([content], `${key}.png`, { type: 'image/png' }),
})

const note = {
  key: ImageKey.make('note'),
  file: new File(['note'], 'note.txt', { type: 'text/plain' }),
}

test('keeps the first slot of an image added twice, whichever upload finishes first', () => {
  const first = namedImage('a.png', 'a')
  const second = namedImage('b.png', 'b')

  const added = addedImages(blankDraft, [picked('a'), picked('b'), picked('again')]).draft
  const withSecond = uploadedImage(added, ImageKey.make('b'), second)
  const withDuplicate = uploadedImage(withSecond, ImageKey.make('again'), first)
  const ready = uploadedImage(withDuplicate, ImageKey.make('a'), first)

  expect(ready.images.map(({ key }) => key)).toEqual([ImageKey.make('a'), ImageKey.make('b')])
  expect(attachmentIds(ready)).toEqual([first.id, second.id])
})

test('rejects only the image above 5 MiB and uploads the image at exactly 5 MiB', () => {
  const { draft, uploads } = addedImages(blankDraft, [
    picked('over', new Uint8Array(5 * 1024 * 1024 + 1)),
    picked('limit', new Uint8Array(5 * 1024 * 1024)),
  ])

  expect(uploads.map(({ key }) => key)).toEqual([ImageKey.make('limit')])
  expect(draft.images.map(({ key }) => key)).toEqual([ImageKey.make('limit')])
  expect(draft.uploadErrors).toEqual(['AttachmentTooLarge'])
})

test('keeps a rejection and an upload failure on screen until the next add', () => {
  const added = addedImages(blankDraft, [picked('kept'), note, picked('failed'), picked('pending')])
  const kept = uploadedImage(added.draft, ImageKey.make('kept'), namedImage('kept.png', 'a'))
  const failed = failedImage(kept, ImageKey.make('failed'), 'Unavailable')
  const removed = removedImage(failed, ImageKey.make('kept'))
  const finished = uploadedImage(removed, ImageKey.make('pending'), namedImage('pending.png', 'b'))

  expect(uploadFailureText(finished.uploadErrors)).toBe(
    'Attach a PNG, JPEG, GIF, or WebP image. Could not upload the images. Select them again to retry.',
  )

  expect(addedImages(finished, [picked('next')]).draft.uploadErrors).toEqual([])
})

test('keeps an upload failure on screen when another add starts before the other uploads finish', () => {
  const added = addedImages(blankDraft, [picked('failed'), picked('pending')]).draft
  const failed = failedImage(added, ImageKey.make('failed'), 'Unavailable')

  const pasted = addedImages(failed, [picked('next'), note]).draft

  expect(pasted.uploadErrors).toEqual(['Unavailable', 'InvalidAttachmentType'])
})
