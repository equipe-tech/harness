import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'

import { imageAttachment } from '../../../../packages/agent-loop/src/attachment.fixture.ts'
import { addedImages, attachmentIds, ImageKey, uploadedImage } from './attachment-draft.ts'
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
  const receipted = { ...withDuplicate, inputId: InputId.make('sent') }
  const ready = uploadedImage(receipted, ImageKey.make('a'), first)

  expect(ready.images.map(({ key }) => key)).toEqual([ImageKey.make('a'), ImageKey.make('b')])
  expect(attachmentIds(ready)).toEqual([first.id, second.id])
  expect(ready.inputId).toBeNull()
})

test('rejects only the image above 5 MiB and uploads the image at exactly 5 MiB', () => {
  const { draft, uploads } = addedImages(blankDraft, [
    picked('over', new Uint8Array(5 * 1024 * 1024 + 1)),
    picked('limit', new Uint8Array(5 * 1024 * 1024)),
  ])

  expect(uploads.map(({ key }) => key)).toEqual([ImageKey.make('limit')])
  expect(draft.images.map(({ key }) => key)).toEqual([ImageKey.make('limit')])
  expect(draft.uploadError).toBe('AttachmentTooLarge')
})
