import { Effect, Schema } from 'effect'

export const MermaidFormat = Schema.Literals(['SVG', 'PNG'])

const withImageUrl = <A, E>(file: Blob, use: (url: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.try(() => URL.createObjectURL(file)),
    use,
    (url) => Effect.sync(() => URL.revokeObjectURL(url)),
  )

const rasterize = (url: string) =>
  Effect.tryPromise(async () => {
    const image = new Image()

    image.src = url

    await image.decode()

    const { naturalWidth: width, naturalHeight: height } = image
    const scale = Math.min(2, 4096 / Math.max(width, height))

    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(width * scale)),
      Math.max(1, Math.round(height * scale)),
    )

    const context = canvas.getContext('2d')

    if (context === null) {
      return null
    }

    context.drawImage(image, 0, 0, canvas.width, canvas.height)

    return canvas.convertToBlob({ type: 'image/png' })
  })

export const exportMermaid = (file: Blob, format: typeof MermaidFormat.Type) =>
  Effect.gen(function* () {
    const image = format === 'SVG' ? file : yield* withImageUrl(file, rasterize)

    if (image === null) {
      return false
    }

    yield* withImageUrl(image, (url) =>
      Effect.try(() => {
        const link = document.createElement('a')

        link.href = url
        link.download = `diagram.${format.toLowerCase()}`

        link.click()
      }),
    )

    return true
  }).pipe(Effect.orElseSucceed(() => false))
