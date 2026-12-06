import { AttachmentId } from '@harness/contracts/input-attachment'

export const imageBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNZsAAAAASUVORK5CYII='

export const imageSha256 = 'f15bf3684e3b07ce88cf839d837927acaee3c717bea5710be77d61f9e8ff0251'

export const imageUpload = {
  name: 'calibration.png',
  mediaType: 'image/png',
  bytes: Buffer.from(imageBase64, 'base64'),
}

export const imageAttachment = {
  id: AttachmentId.make(imageSha256),
  name: imageUpload.name,
  mediaType: 'image/png',
  size: 68,
  sha256: imageSha256,
} as const
