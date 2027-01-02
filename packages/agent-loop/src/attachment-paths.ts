import { extname } from 'node:path'

import { ImageMediaType } from '@harness/contracts/input-attachment'
import { Schema } from 'effect'

const isImage = Schema.is(ImageMediaType)

const attachmentFileExtension = (name: string) => {
  const extension = extname(name).toLowerCase()

  return /^\.[a-z0-9]{1,10}$/u.test(extension) ? extension : '.bin'
}

export const attachmentFileName = ({
  name,
  mediaType,
  sha256,
}: {
  readonly name: string
  readonly mediaType: string
  readonly sha256: string
}) => (isImage(mediaType) ? sha256 : sha256 + attachmentFileExtension(name))
