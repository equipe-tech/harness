import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { readImageColorSpace } from './image-color-space.ts'

const encoder = new TextEncoder()

const profile = (primaries: ReadonlyArray<readonly [number, number, number, number]>) => {
  const view = new DataView(new ArrayBuffer(132 + primaries.length * 32))

  view.setUint32(128, primaries.length)

  for (const [index, [signature, ...xyz]] of primaries.entries()) {
    const tag = 132 + primaries.length * 12 + index * 20

    view.setUint32(132 + index * 12, signature)

    view.setUint32(136 + index * 12, tag)

    view.setUint32(140 + index * 12, 20)

    view.setUint32(tag, 0x58_59_5a_20)

    for (const [axis, value] of xyz.entries()) {
      view.setInt32(tag + 8 + axis * 4, Math.round(value * 65_536))
    }
  }

  return new Uint8Array(view.buffer)
}

const displayP3 = profile([
  [0x72_58_59_5a, 0.5151, 0.2412, -0.0011],
  [0x67_58_59_5a, 0.292, 0.6922, 0.0419],
  [0x62_58_59_5a, 0.1571, 0.0666, 0.7841],
])

const srgb = profile([
  [0x72_58_59_5a, 0.4361, 0.2225, 0.0139],
  [0x67_58_59_5a, 0.3851, 0.7169, 0.0971],
  [0x62_58_59_5a, 0.1431, 0.0606, 0.7141],
])

const pngChunk = (type: string, data: Uint8Array) => {
  const chunk = new Uint8Array(12 + data.length)

  new DataView(chunk.buffer).setUint32(0, data.length)

  chunk.set(encoder.encode(type), 4)

  chunk.set(data, 8)

  return chunk
}

const embedded = async (name: string, icc: Uint8Array<ArrayBuffer>) => {
  const deflated = new Response(
    new Blob([icc]).stream().pipeThrough(new CompressionStream('deflate')),
  )

  return pngChunk(
    'iCCP',
    new Uint8Array([
      ...encoder.encode(name),
      0,
      0,
      ...new Uint8Array(await deflated.arrayBuffer()),
    ]),
  )
}

const coded = (...bytes: ReadonlyArray<number>) => pngChunk('cICP', new Uint8Array(bytes))

const png = (...chunks: ReadonlyArray<Uint8Array<ArrayBuffer>>) =>
  new Blob([
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    ...chunks,
    pngChunk('IDAT', new Uint8Array([0])),
  ])

const jpegPart = (sequence: number, total: number, part: Uint8Array) => {
  const length = part.length + 16

  return new Uint8Array([
    0xff,
    0xe2,
    Math.floor(length / 256),
    length % 256,
    ...encoder.encode('ICC_PROFILE\0'),
    sequence,
    total,
    ...part,
  ])
}

const jpeg = (...parts: ReadonlyArray<Uint8Array<ArrayBuffer>>) =>
  new Blob([new Uint8Array([0xff, 0xd8]), ...parts, new Uint8Array([0xff, 0xda, 0, 2])])

const webp = (icc: Uint8Array<ArrayBuffer>) => {
  const header = new Uint8Array(20)
  const view = new DataView(header.buffer)

  header.set(encoder.encode('RIFF'), 0)

  header.set(encoder.encode('WEBPICCP'), 8)

  view.setUint32(16, icc.length, true)

  return new Blob([header, icc])
}

test.each([
  [
    'PNG with Display P3 code points after an sRGB profile',
    'display-p3',
    png(await embedded('sRGB', srgb), coded(12, 13, 0, 1)),
  ],
  [
    'PNG with sRGB code points after a Display P3 profile',
    'srgb',
    png(await embedded('Display P3', displayP3), coded(1, 13, 0, 1)),
  ],
  [
    'PNG with unsupported code points before a Display P3 profile',
    'display-p3',
    png(coded(1, 13, 0, 0), await embedded('Display P3', displayP3)),
  ],
  [
    'JPEG with a Display P3 profile split out of order',
    'display-p3',
    jpeg(jpegPart(2, 2, displayP3.subarray(100)), jpegPart(1, 2, displayP3.subarray(0, 100))),
  ],
  [
    'JPEG that misses part of its profile',
    'srgb',
    jpeg(jpegPart(1, 2, displayP3.subarray(0, 100))),
  ],
  ['WebP with a Display P3 profile', 'display-p3', webp(displayP3)],
  ['WebP with an sRGB profile', 'srgb', webp(srgb)],
] as const)('reads %s as %s', async (_name, expected, file) => {
  expect(await Effect.runPromise(readImageColorSpace(file))).toBe(expected)
})
