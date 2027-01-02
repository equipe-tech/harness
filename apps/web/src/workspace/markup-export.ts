import { attachmentSizeLimit } from '@harness/contracts/input-attachment'
import { Clock, Effect, Schema } from 'effect'
import { Command } from 'effect/ui'

import { createCanvas, encodeCanvas } from './image-canvas.ts'
import { readImageColorSpace } from './image-color-space.ts'
import { Mark } from './image-markup.ts'
import { labelDirection, labelFont, labelOutline, labelOutlineWidth } from './markup-label.ts'
import { MarkupSize } from './markup-stroke.ts'

const fallbackEdge = 2000
const scaleSteps = [1, 0.75, 0.55]
const markupQuality = 0.92
const qualitySteps = [markupQuality, 0.85, 0.78, 0.68]

const failed = Effect.fail('MarkupFailed' as const)

const orFailed = <A>(value: A | undefined) => (value === undefined ? failed : Effect.succeed(value))

export const exportEdges = (longest: number) => {
  const own = scaleSteps.map((scale) => Math.max(1, Math.round(longest * scale)))

  const smallest = Math.min(...own)
  const shared = scaleSteps.map((scale) => Math.round(fallbackEdge * scale))

  return longest > fallbackEdge ? [...own, ...shared.filter((edge) => edge < smallest)] : own
}

const paintMark = (context: OffscreenCanvasRenderingContext2D, mark: Mark) => {
  if (mark._tag !== 'Text') {
    context.strokeStyle = mark.color

    context.lineWidth = mark.width

    context.stroke(new Path2D(mark.path))

    return
  }

  context.font = labelFont(mark.size)

  context.direction = labelDirection(mark.text)

  context.textAlign = 'left'

  context.lineWidth = labelOutlineWidth(mark.size)

  context.strokeStyle = labelOutline(mark.color)

  context.fillStyle = mark.color

  context.strokeText(mark.text, mark.x, mark.y)

  context.fillText(mark.text, mark.x, mark.y)
}

const resized = Effect.fnUntraced(function* (
  source: OffscreenCanvas,
  edge: number,
  colorSpace: PredefinedColorSpace,
) {
  const scale = Math.min(1, edge / Math.max(source.width, source.height))
  const width = Math.max(1, Math.round(source.width * scale))
  const height = Math.max(1, Math.round(source.height * scale))
  const { canvas, context } = yield* orFailed(createCanvas(width, height, colorSpace))
  const webp = yield* encodeCanvas(canvas, 'image/webp', markupQuality)
  const type = webp === undefined ? 'image/jpeg' : 'image/webp'

  if (type === 'image/jpeg') {
    context.fillStyle = '#ffffff'

    context.fillRect(0, 0, width, height)
  }

  context.drawImage(source, 0, 0, width, height)

  for (const quality of qualitySteps) {
    const blob = yield* encodeCanvas(canvas, type, quality)

    if (blob !== undefined && blob.size <= attachmentSizeLimit) {
      return blob
    }
  }

  return undefined
})

const withinLimit = Effect.fnUntraced(function* (
  canvas: OffscreenCanvas,
  blob: Blob,
  colorSpace: PredefinedColorSpace,
) {
  if (blob.size <= attachmentSizeLimit) {
    return blob
  }

  for (const edge of exportEdges(Math.max(canvas.width, canvas.height))) {
    const fitted = yield* resized(canvas, edge, colorSpace)

    if (fitted !== undefined) {
      return fitted
    }
  }

  return yield* failed
})

const keptTypes = new Set(['image/jpeg', 'image/webp'])

const flattened = Effect.fnUntraced(function* (
  file: File,
  marks: ReadonlyArray<Mark>,
  size: MarkupSize,
) {
  const bitmap = yield* Effect.acquireRelease(
    Effect.tryPromise(() => createImageBitmap(file, { imageOrientation: 'from-image' })),
    (decoded) => Effect.sync(() => decoded.close()),
  )

  const colorSpace = yield* readImageColorSpace(file)

  const { canvas, context } = yield* orFailed(createCanvas(bitmap.width, bitmap.height, colorSpace))

  context.drawImage(bitmap, 0, 0)

  context.scale(bitmap.width / size.width, bitmap.height / size.height)

  context.lineCap = 'round'

  context.lineJoin = 'round'

  for (const mark of marks) {
    paintMark(context, mark)
  }

  const kept = keptTypes.has(file.type)
    ? yield* encodeCanvas(canvas, file.type, markupQuality)
    : undefined

  const encoded = kept ?? (yield* encodeCanvas(canvas, 'image/png', markupQuality))
  const blob = yield* withinLimit(canvas, yield* orFailed(encoded), colorSpace)

  return new File([blob], file.name, {
    type: blob.type,
    lastModified: yield* Clock.currentTimeMillis,
  })
})

export const FlattenMarkup = Command.make(
  'workspace/FlattenMarkup',
  { args: { file: Schema.instanceOf(File), marks: Schema.Array(Mark), size: MarkupSize } },
  ({ file, marks, size }) =>
    flattened(file, marks, size).pipe(
      Effect.scoped,
      Effect.orElseSucceed(() => null),
      Effect.catchDefect(() => Effect.succeed(null)),
    ),
)
