import { Effect, Queue, Stream } from 'effect'
import { Mount } from 'effect/ui'

const ratioOf = (sheet: Element) => {
  const { width, height } = sheet.getBoundingClientRect()

  return width > 0 && height > 0 ? width / height : undefined
}

export const MeasureSheetRatio = Mount.makeStream('MeasureSheetRatio', {}, (node: HTMLElement) =>
  Stream.callback<number>((queue) =>
    Effect.gen(function* () {
      const sheet = node.closest('.sheet')

      if (sheet === null) {
        return
      }

      const report = () => {
        const ratio = ratioOf(sheet)

        if (ratio !== undefined) {
          Queue.offerUnsafe(queue, ratio)
        }
      }

      report()

      if (typeof ResizeObserver !== 'undefined') {
        const resizes = new ResizeObserver(report)

        resizes.observe(sheet)

        yield* Effect.addFinalizer(() => Effect.sync(() => resizes.disconnect()))
      }
    }),
  ).pipe(Stream.changes),
)
