import { Effect } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { mosaicGrid, mosaicOpacity, revealCell } from '../mosaic-cells.ts'

const waitCell = 6
const appearAfter = 200
const frameTime = 80

const isLoaded = (image: HTMLImageElement | null | undefined) =>
  image?.complete === true && image.naturalWidth > 0

const resize = (canvas: HTMLCanvasElement, cell: number) => {
  const { columns, rows } = mosaicGrid(canvas.offsetWidth, canvas.offsetHeight, cell)

  if (canvas.width !== columns || canvas.height !== rows) {
    canvas.width = columns

    canvas.height = rows
  }

  return { columns, rows }
}

const paintWait = (canvas: HTMLCanvasElement, context: CanvasRenderingContext2D, time: number) => {
  const { columns, rows } = resize(canvas, waitCell)

  context.clearRect(0, 0, columns, rows)

  context.fillStyle = getComputedStyle(canvas).color

  for (let index = 0; index < columns * rows; index += 1) {
    const column = index % columns
    const row = Math.floor(index / columns)

    context.globalAlpha = mosaicOpacity(column, row, time)

    context.fillRect(column, row, 1, 1)
  }
}

const paintImage = (
  canvas: HTMLCanvasElement,
  context: CanvasRenderingContext2D,
  image: HTMLImageElement,
  cell: number,
) => {
  const { naturalWidth, naturalHeight } = image
  const { offsetWidth, offsetHeight } = canvas
  const scale = Math.max(offsetWidth / naturalWidth, offsetHeight / naturalHeight)
  const width = offsetWidth / scale
  const height = offsetHeight / scale
  const { columns, rows } = resize(canvas, cell)

  context.globalAlpha = 1

  context.drawImage(
    image,
    (naturalWidth - width) / 2,
    (naturalHeight - height) / 2,
    width,
    height,
    0,
    0,
    columns,
    rows,
  )
}

const attachMosaic = (canvas: HTMLCanvasElement, context: CanvasRenderingContext2D) => {
  const root = canvas.ownerDocument.documentElement
  const container = canvas.closest<HTMLElement>('[data-image-wait]')
  const listening = new AbortController()
  const still = root.hasAttribute('data-reduced-motion')
  let frame = 0
  let began: number | undefined
  let painted: number | undefined

  const finish = () => {
    cancelAnimationFrame(frame)

    canvas.hidden = true
  }

  const wait = (now: number) => {
    began ??= now

    if (now - began >= appearAfter && now - (painted ?? 0) >= frameTime) {
      painted = now

      paintWait(canvas, context, now)
    }

    if (painted === undefined || !still) {
      frame = requestAnimationFrame(wait)
    }
  }

  const reveal = (image: HTMLImageElement) => {
    cancelAnimationFrame(frame)

    if (painted === undefined || still) {
      finish()

      return
    }

    let started: number | undefined

    const step = (now: number) => {
      started ??= now

      const cell = revealCell(now - started)

      if (cell === undefined || !isLoaded(image)) {
        finish()

        return
      }

      paintImage(canvas, context, image, cell)

      frame = requestAnimationFrame(step)
    }

    frame = requestAnimationFrame(step)
  }

  const settled = () => {
    const image = container?.querySelector('img')

    if (image && isLoaded(image)) {
      reveal(image)
    } else {
      finish()
    }
  }

  if (!root.hasAttribute('data-dither') || isLoaded(container?.querySelector('img'))) {
    finish()
  } else {
    for (const type of ['load', 'error']) {
      container?.addEventListener(type, settled, { capture: true, signal: listening.signal })
    }

    frame = requestAnimationFrame(wait)
  }

  return () => {
    listening.abort()

    cancelAnimationFrame(frame)
  }
}

const ImageMosaic = Mount.make('ImageMosaic', {}, (canvas: HTMLCanvasElement) =>
  Effect.gen(function* () {
    const context = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null

    if (context !== null) {
      yield* Effect.acquireRelease(
        Effect.sync(() => attachMosaic(canvas, context)),
        (detach) => Effect.sync(detach),
      )
    }

    return Component.noop
  }),
)

export const imageMosaic = <M>(h: Html.H<M>) =>
  h.canvas.key('mosaic').class('image-mosaic').attr('aria-hidden', 'true').onMount(ImageMosaic())
