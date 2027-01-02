import { detectImageMediaType } from '@harness/contracts/input-attachment'
import { Effect, Stream } from 'effect'

const metadataLimit = 1024 * 1024
const xyzType = 0x58_59_5a_20

const displayP3Primaries = new Map([
  [0x72_58_59_5a, [0.5151, 0.2412, -0.0011]],
  [0x67_58_59_5a, [0.292, 0.6922, 0.0419]],
  [0x62_58_59_5a, [0.1571, 0.0666, 0.7841]],
])

const viewOf = ({ buffer, byteOffset, byteLength }: Uint8Array) =>
  new DataView(buffer, byteOffset, byteLength)

const profileIsDisplayP3 = (profile: DataView) => {
  const end = profile.byteLength

  if (end < 132) {
    return false
  }

  const tags = Math.min(profile.getUint32(128), Math.floor((end - 132) / 12))

  const matches = Array.from({ length: tags }, (_, index) => 132 + index * 12).flatMap((entry) => {
    const primary = displayP3Primaries.get(profile.getUint32(entry))

    if (primary === undefined) {
      return []
    }

    const tag = profile.getUint32(entry + 4)

    return [
      tag + 20 <= end &&
        profile.getUint32(tag) === xyzType &&
        primary.every(
          (value, axis) => Math.abs(profile.getInt32(tag + 8 + axis * 4) / 65_536 - value) <= 0.005,
        ),
    ]
  })

  return matches.length === displayP3Primaries.size && matches.every(Boolean)
}

const joined = (parts: ReadonlyArray<Uint8Array>) => {
  const whole = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0

  for (const part of parts) {
    whole.set(part, offset)

    offset += part.length
  }

  return whole
}

const inflatedProfile = (deflated: Uint8Array<ArrayBuffer>) =>
  Stream.fromReadableStream({
    evaluate: () => new Blob([deflated]).stream().pipeThrough(new DecompressionStream('deflate')),
    onError: () => 'Unreadable' as const,
  }).pipe(
    Stream.runFoldEffect(
      () => ({ parts: Array.of<Uint8Array>(), length: 0 }),
      ({ parts, length }, part) =>
        length + part.length > metadataLimit
          ? Effect.fail('Unreadable' as const)
          : Effect.succeed({ parts: [...parts, part], length: length + part.length }),
    ),
    Effect.map(({ parts }) => joined(parts)),
    Effect.orElseSucceed(() => undefined),
  )

type Chunk = { readonly type: number; readonly data: number; readonly length: number }

const chunkTypes = {
  imageData: 0x49_44_41_54,
  palette: 0x50_4c_54_45,
  codePoints: 0x63_49_43_50,
  profile: 0x69_43_43_50,
}

const pngChunks = (view: DataView) => {
  const chunks: Array<Chunk> = []

  for (let offset = 8; offset + 8 <= view.byteLength;) {
    const length = view.getUint32(offset)
    const type = view.getUint32(offset + 4)
    const data = offset + 8

    if (type === chunkTypes.imageData || data + length > view.byteLength) {
      break
    }

    chunks.push({ type, data, length })

    offset = data + length + 4
  }

  return chunks
}

const supportedPrimaries = new Set([1, 4, 5, 6, 7, 8, 9, 10, 11, 12, 22])
const supportedTransfers = new Set([1, 4, 5, 6, 7, 8, 11, 13, 14, 15, 16, 17, 18])

const codedPrimaries = (view: DataView, chunks: ReadonlyArray<Chunk>) => {
  const palette = chunks.findIndex(({ type }) => type === chunkTypes.palette)

  const coded = chunks
    .slice(0, palette === -1 ? undefined : palette)
    .find(({ type, length }) => type === chunkTypes.codePoints && length === 4)

  if (coded === undefined) {
    return undefined
  }

  const primaries = view.getUint8(coded.data)

  return supportedPrimaries.has(primaries) &&
    supportedTransfers.has(view.getUint8(coded.data + 1)) &&
    view.getUint16(coded.data + 2) === 1
    ? primaries
    : undefined
}

const pngProfile = (bytes: Uint8Array<ArrayBuffer>, chunks: ReadonlyArray<Chunk>) => {
  const chunk = chunks.find(({ type }) => type === chunkTypes.profile)

  if (chunk === undefined) {
    return undefined
  }

  const { data, length } = chunk
  const name = bytes.subarray(data, data + Math.min(length, 80)).indexOf(0)

  return name > 0 && name + 2 <= length && bytes[data + name + 1] === 0
    ? bytes.slice(data + name + 2, data + length)
    : undefined
}

const pngIsDisplayP3 = Effect.fnUntraced(function* (bytes: Uint8Array<ArrayBuffer>) {
  const view = viewOf(bytes)
  const chunks = pngChunks(view)
  const primaries = codedPrimaries(view, chunks)

  if (primaries !== undefined) {
    return primaries === 12
  }

  const deflated = pngProfile(bytes, chunks)
  const profile = deflated && (yield* inflatedProfile(deflated))

  return profile !== undefined && profileIsDisplayP3(viewOf(profile))
})

type Segment = { readonly marker: number; readonly start: number; readonly end: number }

const isStandalone = (marker: number) => marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)

const segmentAt = (view: DataView, offset: number): Segment | undefined => {
  const end = offset + 2 + view.getUint16(offset + 2)

  return end < offset + 4 || end > view.byteLength
    ? undefined
    : { marker: view.getUint8(offset + 1), start: offset + 4, end }
}

const jpegSegments = (view: DataView) => {
  const segments: Array<Segment> = []
  let offset = 2

  while (offset + 4 <= view.byteLength && view.getUint8(offset) === 0xff) {
    const marker = view.getUint8(offset + 1)

    if (marker === 0xff || isStandalone(marker)) {
      offset += marker === 0xff ? 1 : 2

      continue
    }

    const segment = marker === 0xda || marker === 0xd9 ? undefined : segmentAt(view, offset)

    if (segment === undefined) {
      break
    }

    segments.push(segment)

    offset = segment.end
  }

  return segments
}

const profileSignature = 'ICC_PROFILE\0'

const holdsProfile = (bytes: Uint8Array, { marker, start, end }: Segment) =>
  marker === 0xe2 &&
  end > start + 14 &&
  String.fromCharCode(...bytes.subarray(start, start + 12)) === profileSignature

const jpegProfile = (bytes: Uint8Array) => {
  const view = viewOf(bytes)
  const parts = new Map<number, Uint8Array>()
  let count: number | undefined

  for (const { start, end } of jpegSegments(view).filter((segment) =>
    holdsProfile(bytes, segment),
  )) {
    const sequence = view.getUint8(start + 12)
    const total = view.getUint8(start + 13)

    if (sequence >= 1 && sequence <= total && total === (count ?? total) && !parts.has(sequence)) {
      count = total

      parts.set(sequence, bytes.subarray(start + 14, end))
    }
  }

  return count === undefined || parts.size < count
    ? undefined
    : joined([...parts].toSorted(([first], [second]) => first - second).map(([, part]) => part))
}

const webpProfile = (bytes: Uint8Array) => {
  const view = viewOf(bytes)

  for (let offset = 12; offset + 8 <= bytes.length;) {
    const length = view.getUint32(offset + 4, true)
    const data = offset + 8

    if (data + length > bytes.length) {
      return undefined
    }

    if (view.getUint32(offset) === 0x49_43_43_50) {
      return bytes.subarray(data, data + length)
    }

    offset = data + length + (length % 2)
  }

  return undefined
}

const isDisplayP3 = (bytes: Uint8Array<ArrayBuffer>, type: string) => {
  if (type === 'image/png') {
    return pngIsDisplayP3(bytes)
  }

  const profile = type === 'image/jpeg' ? jpegProfile(bytes) : webpProfile(bytes)

  return Effect.succeed(profile !== undefined && profileIsDisplayP3(viewOf(profile)))
}

const profiledTypes = new Set<string | undefined>(['image/png', 'image/jpeg', 'image/webp'])

export const readImageColorSpace = Effect.fnUntraced(function* (file: Blob) {
  const bytes = yield* Effect.tryPromise(
    async () => new Uint8Array(await file.slice(0, metadataLimit).arrayBuffer()),
  )

  const type = detectImageMediaType(bytes)

  const displayP3 =
    type !== undefined && profiledTypes.has(type) && (yield* isDisplayP3(bytes, type))

  return displayP3 ? ('display-p3' as const) : ('srgb' as const)
})
