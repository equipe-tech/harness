import { AttachmentId } from '@harness/contracts/input-attachment'
import type { InputAttachment } from '@harness/contracts/input-attachment'

export const previewImageBytes = await Bun.file(
  new URL('../assets/preview-quote.png', import.meta.url),
).bytes()

const digest = (data: Uint8Array | string) =>
  new Bun.CryptoHasher('sha256').update(data).digest('hex')

const sha256 = digest(previewImageBytes)

export const previewImage = (name: string): InputAttachment => ({
  id: AttachmentId.make(digest(JSON.stringify([name, sha256]))),
  name,
  mediaType: 'image/png',
  size: previewImageBytes.length,
  sha256,
})
