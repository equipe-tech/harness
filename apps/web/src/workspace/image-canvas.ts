import { Effect } from 'effect'

export const createCanvas = (
  width: number,
  height: number,
  colorSpace: PredefinedColorSpace = 'srgb',
) => {
  if (typeof OffscreenCanvas === 'undefined') {
    return undefined
  }

  const canvas = new OffscreenCanvas(width, height)
  const context = canvas.getContext('2d', { colorSpace })

  return context === null ? undefined : { canvas, context }
}

export const encodeCanvas = (canvas: OffscreenCanvas, type: string, quality: number) =>
  Effect.tryPromise(() => canvas.convertToBlob({ type, quality })).pipe(
    Effect.map((blob) => (blob.type === type ? blob : undefined)),
  )
