import { expect, test } from 'bun:test'

import { namedImage } from '../../../../packages/agent-loop/src/attachment.fixture.ts'
import {
  addedImages,
  attachmentIds,
  failedImage,
  ImageKey,
  removedImage,
  supportedPicks,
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

const sized = (key: string, name: string, type: string, size: number) => ({
  key: ImageKey.make(key),
  file: new File([new Uint8Array(size)], name, { type }),
})

test('accepts files up to 20 MiB beside four images and rejects empty files', () => {
  const images = ['a', 'b', 'c', 'd'].map((key) => picked(key))

  const { draft, uploads } = addedImages(blankDraft, [
    ...images,
    sized('limit', 'limit.bin', '', 20 * 1024 * 1024),
    sized('over', 'over.bin', '', 20 * 1024 * 1024 + 1),
    sized('empty', 'empty.txt', 'text/plain', 0),
    picked('fifth'),
    note,
  ])

  expect(uploads.map(({ key }) => String(key))).toEqual(['a', 'b', 'c', 'd', 'limit', 'note'])

  expect(draft.uploadErrors).toEqual([
    'AttachmentTooLarge',
    'EmptyAttachment',
    'TooManyAttachments',
  ])
})

const paste = (key: string) => ({
  key: ImageKey.make(key),
  file: new File([`${key} text`], 'pasted-text.txt', { type: 'text/plain' }),
  pastedText: true as const,
})

const names = (draft: typeof blankDraft) => draft.images.map(({ file }) => file.name)

test('names pastes of one tick apart and frees the name of a removed or refused paste', () => {
  const two = addedImages(blankDraft, [paste('first'), paste('second')]).draft
  const three = addedImages(two, [paste('third')]).draft
  const freed = addedImages(removedImage(three, ImageKey.make('first')), [paste('fourth')]).draft

  expect(names(three)).toEqual(['pasted-text.txt', 'pasted-text-2.txt', 'pasted-text-3.txt'])
  expect(names(freed)).toEqual(['pasted-text-2.txt', 'pasted-text-3.txt', 'pasted-text.txt'])
})

test('a model without image input takes the files of a selection and refuses its images', () => {
  const { images, rejected } = supportedPicks([picked('chart'), note], [], false)

  expect(images).toEqual([note])
  expect(uploadFailureText(rejected)).toBe('This model does not accept images.')
  expect(supportedPicks([picked('chart')], [], true).rejected).toEqual([])
})

test('rejects only the image above 5 MiB and uploads the image at exactly 5 MiB', () => {
  const { draft, uploads } = addedImages(blankDraft, [
    picked('over', new Uint8Array(5 * 1024 * 1024 + 1)),
    picked('limit', new Uint8Array(5 * 1024 * 1024)),
  ])

  expect(uploads.map(({ key }) => key)).toEqual([ImageKey.make('limit')])
  expect(draft.images.map(({ key }) => key)).toEqual([ImageKey.make('limit')])
  expect(draft.uploadErrors).toEqual(['ImageTooLarge'])
})

test('keeps a rejection and an upload failure on screen until the next add', () => {
  const added = addedImages(blankDraft, [
    picked('kept'),
    picked('empty', ''),
    picked('failed'),
    picked('pending'),
  ])

  const kept = uploadedImage(added.draft, ImageKey.make('kept'), namedImage('kept.png', 'a'))
  const failed = failedImage(kept, ImageKey.make('failed'), 'Unavailable')
  const removed = removedImage(failed, ImageKey.make('kept'))
  const finished = uploadedImage(removed, ImageKey.make('pending'), namedImage('pending.png', 'b'))

  expect(uploadFailureText(finished.uploadErrors)).toBe(
    'An empty file cannot be attached. Could not upload the attachments. Select them again to retry.',
  )

  expect(addedImages(finished, [picked('next')]).draft.uploadErrors).toEqual([])
})

test('keeps an upload failure on screen when another add starts before the other uploads finish', () => {
  const added = addedImages(blankDraft, [picked('failed'), picked('pending')]).draft
  const failed = failedImage(added, ImageKey.make('failed'), 'Unavailable')

  const pasted = addedImages(failed, [picked('next'), picked('empty', '')]).draft

  expect(pasted.uploadErrors).toEqual(['Unavailable', 'EmptyAttachment'])
})
