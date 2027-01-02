export type Box = {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

type Size = { readonly width: number; readonly height: number }

const gap = 6
const margin = 8
const releaseInset = 16

export const toolbarWidth = ({ left, right }: Box) => Math.max(0, right - left - 2 * margin)

type Placement = {
  readonly bounds: Box
  readonly selection: Pick<Box, 'top' | 'bottom'>
  readonly anchorLeft: number
  readonly releaseX: number | null
  readonly touchClearance: number
}

export const toolbarPlace = (
  { bounds, selection, anchorLeft, releaseX, touchClearance }: Placement,
  size: Size,
) => {
  const minLeft = bounds.left + margin
  const maxLeft = bounds.right - margin - size.width
  const minTop = bounds.top + margin
  const maxTop = bounds.bottom - margin - size.height
  const left = releaseX === null ? anchorLeft : releaseX - releaseInset
  const below = Math.max(selection.bottom + touchClearance + gap, minTop)
  const above = Math.min(selection.top - gap - size.height, maxTop)
  const otherwise = above >= minTop ? above : Math.max(minTop, maxTop)

  return {
    left: Math.max(minLeft, Math.min(left, maxLeft)),
    top: below <= maxTop ? below : otherwise,
  }
}

const clipBox = (element: Element): Box | undefined => {
  const { overflowX, overflowY } = getComputedStyle(element)
  const clipsX = overflowX !== 'visible'
  const clipsY = overflowY !== 'visible'

  if (!clipsX && !clipsY) {
    return undefined
  }

  const box = element.getBoundingClientRect()
  const left = box.left + element.clientLeft
  const top = box.top + element.clientTop

  return {
    left: clipsX ? left : Number.NEGATIVE_INFINITY,
    right: clipsX ? left + element.clientWidth : Number.POSITIVE_INFINITY,
    top: clipsY ? top : Number.NEGATIVE_INFINITY,
    bottom: clipsY ? top + element.clientHeight : Number.POSITIVE_INFINITY,
  }
}

export const clipBoxes = (element: Element | null, until: Element) => {
  const clips: Array<Box> = []

  for (let current = element; current && current !== until; current = current.parentElement) {
    const clip = clipBox(current)

    if (clip !== undefined) {
      clips.push(clip)
    }
  }

  return clips
}

export const clippedBox = (box: Box, clips: ReadonlyArray<Box>): Box => ({
  left: Math.max(box.left, ...clips.map(({ left }) => left)),
  top: Math.max(box.top, ...clips.map(({ top }) => top)),
  right: Math.min(box.right, ...clips.map(({ right }) => right)),
  bottom: Math.min(box.bottom, ...clips.map(({ bottom }) => bottom)),
})

export const isBoxVisible = (box: Box, clips: ReadonlyArray<Box>) => {
  const { left, top, right, bottom } = clippedBox(box, clips)

  return right > left && bottom > top
}

export const shiftedBox = ({ left, top, right, bottom }: Box, origin: Box): Box => ({
  left: left - origin.left,
  top: top - origin.top,
  right: right - origin.left,
  bottom: bottom - origin.top,
})
