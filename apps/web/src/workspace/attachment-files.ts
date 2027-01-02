import { ImageMediaType } from '@harness/contracts/input-attachment'
import { Schema } from 'effect'

const imageTypes = new Map<string, ImageMediaType>([
  ['gif', 'image/gif'],
  ['jfif', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['jpg', 'image/jpeg'],
  ['png', 'image/png'],
  ['webp', 'image/webp'],
])

const genericTypes = new Set([
  '',
  'application/octet-stream',
  'binary/octet-stream',
  'application/unknown',
])

const isImageMediaType = Schema.is(ImageMediaType)

const imageType = ({ name, type: declared }: Pick<File, 'name' | 'type'>) => {
  const type = declared.split(';', 1)[0]?.trim().toLowerCase() ?? ''

  if (type === 'image/jpg') {
    return 'image/jpeg'
  }

  if (isImageMediaType(type)) {
    return type
  }

  return genericTypes.has(type) && name.includes('.')
    ? imageTypes.get(name.slice(name.lastIndexOf('.') + 1).toLowerCase())
    : undefined
}

export const isImageFile = (file: Pick<File, 'name' | 'type'>) => imageType(file) !== undefined

export const typedImageFile = (file: File) => {
  const type = imageType(file)

  return type === undefined || type === file.type
    ? file
    : new File([file], file.name, { type, lastModified: file.lastModified })
}

export const splitTransfer = (transfer: DataTransfer | null) => {
  const files: Array<File> = []
  let folders = 0

  for (const item of transfer?.items ?? []) {
    const file = item.kind === 'file' ? item.getAsFile() : null

    if (item.kind === 'file' && item.webkitGetAsEntry()?.isDirectory === true) {
      folders += 1
    } else if (file !== null) {
      files.push(file)
    }
  }

  return { files, folders }
}

export const namesOnly = (text: string, files: ReadonlyArray<Pick<File, 'name'>>) => {
  const lines = text.split(/\r?\n/u).filter((line) => line !== '')
  const names = new Set(files.map(({ name }) => name))

  return lines.length > 0 && lines.every((line) => names.has(line))
}

const units = ['B', 'KB', 'MB']

export const attachmentSize = (bytes: number) => {
  let size = bytes
  let unit = 0

  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024

    unit += 1
  }

  return `${size < 10 && unit > 0 ? Number(size.toFixed(1)) : Math.round(size)} ${units[unit]}`
}
