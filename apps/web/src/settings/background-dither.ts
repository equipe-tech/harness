import { Schema } from 'effect'

export const DitherSettings = Schema.Struct({
  size: Schema.Number,
  strength: Schema.Number,
  contrast: Schema.Number,
})

type DitherSettings = typeof DitherSettings.Type

export const DitherRequest = Schema.Struct({
  image: Schema.instanceOf(Blob),
  settings: DitherSettings,
})

const gridEdge = 1640

const curve = 1.06

const pull = 0.3

const threshold = (x: number, y: number) => {
  let rank = 0

  for (let bit = 0; bit < 3; bit += 1) {
    rank |= (((((x ^ y) >> bit) & 1) << 1) | ((y >> bit) & 1)) << (4 - 2 * bit)
  }

  return (rank + 0.5) / 64
}

export const ditherPixels = (
  pixels: Uint8ClampedArray,
  width: number,
  { strength, contrast }: Omit<DitherSettings, 'size'>,
) => {
  const dithered = new Uint8ClampedArray(pixels.length)

  for (let index = 0; index < pixels.length; index += 4) {
    const cell = index / 4
    const red = (pixels[index] ?? 0) / 255
    const green = (pixels[index + 1] ?? 0) / 255
    const blue = (pixels[index + 2] ?? 0) / 255
    const r = red ** curve
    const g = green ** curve
    const b = blue ** curve
    const light = 0.2126 * r + 0.7152 * g + 0.0722 * b
    const share = Math.min(Math.max(light + (0.5 - light) * pull, 0.06), 0.94)

    const room = Math.min(
      (1 - r) / (1 - share),
      r / share,
      (1 - g) / (1 - share),
      g / share,
      (1 - b) / (1 - share),
      b / share,
    )

    const lit = share > threshold(cell % width, Math.floor(cell / width))
    const shift = contrast * room * (lit ? 1 - share : -share)

    dithered[index] = 255 * (red + strength * (r + shift - red))
    dithered[index + 1] = 255 * (green + strength * (g + shift - green))
    dithered[index + 2] = 255 * (blue + strength * (b + shift - blue))
    dithered[index + 3] = pixels[index + 3] ?? 255
  }

  return dithered
}

export const renderDither = async ({ image, settings }: typeof DitherRequest.Type) => {
  const bitmap = await createImageBitmap(image)

  try {
    const scale = gridEdge / settings.size / Math.max(bitmap.width, bitmap.height)
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = new OffscreenCanvas(width, height)
    const context = canvas.getContext('2d')

    if (context === null) {
      return image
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
