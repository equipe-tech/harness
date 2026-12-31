import { Stream } from 'effect'
import { Mount } from 'effect/ui'

import { measuredOnResize } from '#components/MeasuredOnResize'

const ratioOf = (sheet: Element) => {
  const { width, height } = sheet.getBoundingClientRect()

  return width > 0 && height > 0 ? width / height : undefined
}

export const MeasureSheetRatio = Mount.makeStream('MeasureSheetRatio', {}, (node: HTMLElement) => {
  const sheet = node.closest('.sheet')

  return sheet === null
    ? Stream.never
    : measuredOnResize([sheet], () => ratioOf(sheet)).pipe(
        Stream.filter((ratio) => ratio !== undefined),
        Stream.changes,
      )
})
