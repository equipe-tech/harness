import { Effect } from 'effect'
import { HtmlFiles } from 'effect/ui/html'

import type { PickedImage } from './attachment-draft.ts'

const entryBudget = 2_700_000
const imageBudget = 1_300_000
const longestEdge = 2000
const scales = [1, 0.75, 0.55]
const qualities = [0.92, 0.85, 0.78, 0.68]

const encodedLength = ({ size }: Blob) => 4 * Math.ceil(size / 3)

const unreadable = () => 'ImageUnreadable' as const

const drawnImage = (bitmap: ImageBitmap, scale: number, type: string) => {
  const edge = Math.max(bitmap.width, bitmap.height)
  const ratio = (Math.min(longestEdge, edge) * scale) / edge
  const width = Math.max(1, Math.round(bitmap.width * ratio))
  const height = Math.max(1, Math.round(bitmap.height * ratio))
  const canvas = new OffscreenCanvas(width, height)
  const context = canvas.getContext('2d')

  if (context === null) {
    throw new Error('No canvas is available')
  }

  if (type === 'image/jpeg') {
    context.fillStyle = '#ffffff'

    context.fillRect(0, 0, width, height)
  }

  context.drawImage(bitmap, 0, 0, width, height)

  return canvas
}

const canvasType = async () => {
  const probe = new OffscreenCanvas(1, 1)

  probe.getContext('2d')

  const { type } = await probe.convertToBlob({ type: 'image/webp' })

  return type === 'image/webp' ? type : 'image/jpeg'
}

const smallerImage = async (bitmap: ImageBitmap, budget: number) => {
  const type = await canvasType()

  for (const scale of scales) {
    const canvas = drawnImage(bitmap, scale, type)

    for (const quality of qualities) {
      const blob = await canvas.convertToBlob({ type, quality })

      if (encodedLength(blob) <= budget) {
        return blob
      }
    }
  }

  return undefined
}

const fittedFile = (file: File, budget: number) =>
  encodedLength(file) <= budget
    ? Effect.succeed(file)
    : Effect.acquireUseRelease(
        Effect.tryPromise({ try: () => createImageBitmap(file), catch: unreadable }),
        (bitmap) =>
          Effect.tryPromise({ try: () => smallerImage(bitmap, budget), catch: unreadable }),
        (bitmap) => Effect.sync(() => bitmap.close()),
      ).pipe(
        Effect.flatMap((blob) =>
          blob === undefined
            ? Effect.fail('ImageTooLarge' as const)
            : Effect.succeed(new File([blob], file.name, { type: blob.type })),
        ),
      )

export const fittedImages = (images: ReadonlyArray<PickedImage>) =>
  Effect.forEach(images, ({ key, file }) =>
    Effect.gen(function* () {
      const budget = Math.min(imageBudget, Math.floor(entryBudget / images.length))
      const fitted = yield* fittedFile(file, budget)
      const bytes = yield* HtmlFiles.readAsBytes(fitted).pipe(Effect.mapError(unreadable))

      return { key, file: fitted, bytes }
    }),
  )
