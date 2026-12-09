import { expect, test } from 'bun:test'

import { AttachmentId } from '@harness/contracts/input-attachment'

import { imageAttachment } from '../../../../packages/agent-loop/src/attachment.fixture.ts'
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

const attachment = (name: string, hex: string) => ({
  ...imageAttachment,
  id: AttachmentId.make(hex.repeat(64)),
  name,
})

const picked = (key: string, content: BlobPart = 'image') => ({
  key: ImageKey.make(key),
  file: new File([content], `${key}.png`, { type: 'image/png' }),
})

test('keeps the first slot of an image added twice, whichever upload finishes first', () => {
  const first = attachment('a.png', 'a')
  const second = attachment('b.png', 'b')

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

test('counts images still uploading toward the limit of four on a later add', () => {
  const added = addedImages(blankDraft, [picked('done'), picked('first'), picked('second')]).draft
  const uploaded = uploadedImage(added, ImageKey.make('done'), attachment('done.png', 'a'))
  const { draft, uploads } = addedImages(uploaded, [picked('fourth'), picked('fifth')])

  expect(uploads.map(({ key }) => key)).toEqual([ImageKey.make('fourth')])
  expect(draft.uploadErrors).toEqual(['TooManyAttachments'])
})

test('keeps a rejection and an upload failure on screen until the next add', () => {
  const note = {
    key: ImageKey.make('note'),
    file: new File(['note'], 'note.txt', { type: 'text/plain' }),
  }

  const added = addedImages(blankDraft, [picked('kept'), note, picked('failed'), picked('pending')])
  const kept = uploadedImage(added.draft, ImageKey.make('kept'), attachment('kept.png', 'a'))
  const failed = failedImage(kept, ImageKey.make('failed'), 'Unavailable')
  const removed = removedImage(failed, ImageKey.make('kept'))
  const finished = uploadedImage(removed, ImageKey.make('pending'), attachment('pending.png', 'b'))

  expect(uploadFailureText(finished.uploadErrors)).toBe(
    'Attach a PNG, JPEG, GIF, or WebP image. Could not upload the images. Select them again to retry.',
  )

  expect(addedImages(finished, [picked('next')]).draft.uploadErrors).toEqual([])
})

test('keeps an upload failure on screen when another add starts before the other uploads finish', () => {
  const added = addedImages(blankDraft, [picked('failed'), picked('pending')]).draft
  const failed = failedImage(added, ImageKey.make('failed'), 'Unavailable')

  const note = {
    key: ImageKey.make('note'),
    file: new File(['n'], 'n.txt', { type: 'text/plain' }),
  }

  const pasted = addedImages(failed, [picked('next'), note]).draft

  expect(pasted.uploadErrors).toEqual(['Unavailable', 'InvalidAttachmentType'])
})

const upload = (draft: typeof blankDraft, key: string, hex: string) =>
  uploadedImage(
    addedImages(draft, [picked(key)]).draft,
    ImageKey.make(key),
    attachment(`${hex}.png`, hex),
  )

test('keeps a send failure until an upload changes the attachments', () => {
  const failed = {
    ...upload(blankDraft, 'a', 'a'),
    error: 'Unavailable' as const,
  }

  const duplicate = upload(failed, 'again', 'a')
  const changed = upload(duplicate, 'b', 'b')

  expect([duplicate.error, changed.error]).toEqual(['Unavailable', null])
})
