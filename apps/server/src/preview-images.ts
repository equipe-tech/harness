import { AttachmentId } from '@harness/contracts/input-attachment'
import type {
  FileAttachment,
  ImageAttachment,
  InputAttachment,
} from '@harness/contracts/input-attachment'

const previewImageBytes = await Bun.file(
  new URL('../assets/preview-quote.png', import.meta.url),
).bytes()

const digest = (data: Uint8Array | string) =>
  new Bun.CryptoHasher('sha256').update(data).digest('hex')

const sha256 = digest(previewImageBytes)

export const previewImage = (name: string): ImageAttachment => ({
  id: AttachmentId.make(digest(JSON.stringify([name, sha256]))),
  name,
  mediaType: 'image/png',
  size: previewImageBytes.length,
  sha256,
})

const fileContents = new Map<string, Uint8Array>()

export const previewFile = (name: string, mediaType: string, text: string): FileAttachment => {
  const bytes = new TextEncoder().encode(text)
  const hash = digest(bytes)
  const id = AttachmentId.make(digest(JSON.stringify(['File', name, mediaType, hash])))

  fileContents.set(id, bytes)

  return { id, name, mediaType, size: bytes.length, sha256: hash, path: `/preview/${hash}.txt` }
}

export const previewAttachmentBytes = ({ id }: InputAttachment) =>
  fileContents.get(id) ?? previewImageBytes
