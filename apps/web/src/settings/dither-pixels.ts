type DitherParams = {
  readonly size: number
  readonly strength: number
  readonly contrast: number
}

export type DitherInput = {
  readonly image: Blob
  readonly settings: DitherParams
}

const gridEdge = 1640

const curve = 1.06

const pull = 0.3

const normLut = Float64Array.from({ length: 256 }, (_, value) => value / 255)

const gammaLut = Float64Array.from({ length: 256 }, (_, value) => (value / 255) ** curve)

const bayerLut = Float64Array.from({ length: 64 }, (_, index) => {
  const x = index & 7
  const y = index >> 3
  let rank = 0

  for (let bit = 0; bit < 3; bit += 1) {
    rank |= (((((x ^ y) >> bit) & 1) << 1) | ((y >> bit) & 1)) << (4 - 2 * bit)
  }

  return (rank + 0.5) / 64
})

const byteAt = (pixels: Uint8ClampedArray, index: number, fallback = 0): number =>
  pixels[index] ?? fallback

const lutAt = (table: Float64Array, index: number): number => table[index] ?? 0

const writePixel = (
  pixels: Uint8ClampedArray,
  dithered: Uint8ClampedArray,
  index: number,
  threshold: number,
  strength: number,
  contrast: number,
) => {
  const rByte = byteAt(pixels, index)
  const gByte = byteAt(pixels, index + 1)
  const bByte = byteAt(pixels, index + 2)
  const red = lutAt(normLut, rByte)
  const green = lutAt(normLut, gByte)
  const blue = lutAt(normLut, bByte)
  const r = lutAt(gammaLut, rByte)
  const g = lutAt(gammaLut, gByte)
  const b = lutAt(gammaLut, bByte)
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b
  const share = Math.min(Math.max(light + (0.5 - light) * pull, 0.06), 0.94)
  const invShare = 1 - share

  const room = Math.min(
    (1 - r) / invShare,
    r / share,
    (1 - g) / invShare,
    g / share,
    (1 - b) / invShare,
    b / share,
  )

  const shift = contrast * room * (share > threshold ? invShare : -share)

  dithered[index] = 255 * (red + strength * (r + shift - red))
  dithered[index + 1] = 255 * (green + strength * (g + shift - green))
  dithered[index + 2] = 255 * (blue + strength * (b + shift - blue))
  dithered[index + 3] = byteAt(pixels, index + 3, 255)
}

export const ditherPixels = (
  pixels: Uint8ClampedArray,
  width: number,
  { strength, contrast }: Omit<DitherParams, 'size'>,
) => {
  const dithered = new Uint8ClampedArray(pixels.length)
  const height = width > 0 ? Math.ceil(pixels.length / (4 * width)) : 0
  let index = 0

  for (let y = 0; y < height && index < pixels.length; y += 1) {
    const rowOffset = (y & 7) << 3

    for (let x = 0; x < width && index < pixels.length; x += 1, index += 4) {
      writePixel(pixels, dithered, index, lutAt(bayerLut, rowOffset | (x & 7)), strength, contrast)
    }
  }

  return dithered
}

export const renderDither = async ({ image, settings }: DitherInput) => {
  const bitmap = await createImageBitmap(image)

  try {
    const scale = gridEdge / settings.size / Math.max(bitmap.width, bitmap.height)
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = new OffscreenCanvas(width, height)
    const context = canvas.getContext('2d')

    if (context === null) {
      return null
    }

    context.imageSmoothingQuality = 'high'

    context.drawImage(bitmap, 0, 0, width, height)

    const frame = context.getImageData(0, 0, width, height)

    context.putImageData(
      new ImageData(ditherPixels(frame.data, width, settings), width, height),
      0,
      0,
    )

    return await canvas.convertToBlob({ type: 'image/png' })
  } finally {
    bitmap.close()
  }
}
