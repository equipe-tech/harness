const label = 'Harness wallpaper: '
const jpegComment = 0xfe

export const namedJpeg = (jpeg: Blob, name: string) => {
  const comment = new TextEncoder().encode(label + name)
  const length = comment.length + 2

  if (length > 0xff_ff) {
    return null
  }

  const marker = new Uint8Array([0xff, jpegComment, length >> 8, length & 0xff])

  return new Blob([jpeg.slice(0, 2), marker, comment, jpeg.slice(2)], { type: jpeg.type })
}

const jpegName = (bytes: Uint8Array) => {
  if (bytes[2] !== 0xff || bytes[3] !== jpegComment || bytes.length < 8) {
    return undefined
  }

  const end = 4 + new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint16(4)

  if (end >= bytes.length || bytes[end] !== 0xff) {
    return undefined
  }

  const text = new TextDecoder().decode(bytes.subarray(6, end))

  return text.startsWith(label) ? { end, name: text.slice(label.length) } : undefined
}

export const wallpaperFile = (bytes: Uint8Array<ArrayBuffer>, type: string, fallback: string) => {
  const comment = type === 'image/jpeg' ? jpegName(bytes) : undefined

  return comment
    ? new File([bytes.subarray(0, 2), bytes.subarray(comment.end)], comment.name, { type })
    : new File([bytes], fallback, { type })
}
