import { Effect, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { paintVariables, Variables } from '#components/StyleVariables'

import { rasterPlot } from '../usage-plot.ts'
import type { UsageDrawing } from '../usage-plot.ts'

const PlotArgs = {
  heights: Schema.Array(Schema.Array(Schema.Finite)),
  strengths: Schema.Array(Schema.Finite),
}

const cellSize = 2
const shapeDuration = 320
const strengthDuration = 160

const readInk = (context: CanvasRenderingContext2D, node: Element) => {
  context.clearRect(0, 0, 1, 1)

  context.fillStyle = getComputedStyle(node).color

  context.fillRect(0, 0, 1, 1)

  const [red = 0, green = 0, blue = 0] = context.getImageData(0, 0, 1, 1).data

  return [red, green, blue] as const
}

const mixed = (from: number, to: number, progress: number) => from + (to - from) * progress

const blended = (from: UsageDrawing, to: UsageDrawing, progress: number): UsageDrawing => ({
  heights: to.heights.map((column, slot) =>
    column.map((height, band) => mixed(from.heights[slot]?.[band] ?? 0, height, progress)),
  ),
  strengths: to.strengths.map((strength, band) =>
    mixed(from.strengths[band] ?? 0, strength, progress),
  ),
})

const sameHeights = ({ heights: left }: UsageDrawing, { heights: right }: UsageDrawing) =>
  left.length === right.length &&
  left.every((column, slot) => column.every((height, band) => height === right[slot]?.[band]))

const makePlot = (
  canvas: HTMLCanvasElement,
  context: CanvasRenderingContext2D,
  initial: UsageDrawing,
) => {
  const root = canvas.ownerDocument.documentElement
  let target = initial
  let shown: UsageDrawing | undefined
  let frame = 0

  const draw = (drawing: UsageDrawing) => {
    const dithered = root.hasAttribute('data-dither')
    const unit = dithered ? 1 / cellSize : devicePixelRatio
    const width = Math.max(1, Math.round(canvas.offsetWidth * unit))
    const height = Math.max(1, Math.round(canvas.offsetHeight * unit))

    canvas.width = width

    canvas.height = height

    const inks = [...(canvas.parentElement?.querySelectorAll('[data-ink]') ?? [])].map((node) =>
      readInk(context, node),
    )

    shown = drawing

    context.putImageData(
      new ImageData(rasterPlot({ ...drawing, inks, dithered, unit }, width, height), width, height),
      0,
      0,
    )
  }

  const repaint = () => {
    cancelAnimationFrame(frame)

    if (canvas.offsetWidth > 0) {
      draw(target)
    }
  }

  const change = (next: UsageDrawing) => {
    const from = shown

    target = next

    if (
      from === undefined ||
      from.heights.length !== next.heights.length ||
      root.hasAttribute('data-reduced-motion')
    ) {
      repaint()

      return
    }

    cancelAnimationFrame(frame)

    const duration = sameHeights(from, next) ? strengthDuration : shapeDuration
    let started: number | undefined

    const step = (now: number) => {
      started ??= now

      const progress = Math.min(1, (now - started) / duration)

      draw(progress === 1 ? next : blended(from, next, 1 - (1 - progress) ** 3))

      if (progress < 1) {
        frame = requestAnimationFrame(step)
      }
    }

    frame = requestAnimationFrame(step)
  }

  return { repaint, change, stop: () => cancelAnimationFrame(frame) }
}

const PaintUsagePlot = Mount.make(
  'PaintUsagePlot',
  { args: PlotArgs },
  (canvas: HTMLCanvasElement, initial, changes) =>
    Effect.gen(function* () {
      const context = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null

      if (context === null || typeof ResizeObserver === 'undefined') {
        return Component.noop
      }

      const plot = makePlot(canvas, context, initial)
      const resizes = new ResizeObserver(plot.repaint)
      const themes = new MutationObserver(plot.repaint)

      resizes.observe(canvas)

      themes.observe(canvas.ownerDocument.documentElement, { attributes: true })

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          resizes.disconnect()

          themes.disconnect()

          plot.stop()
        }),
      )

      yield* Stream.runForEach(changes, (args) => Effect.sync(() => plot.change(args)))

      return Component.noop
    }),
)

export const usagePlot = <M>(h: Html.H<M>, drawing: UsageDrawing, inks: ReadonlyArray<string>) =>
  h.div
    .key('plot')
    .class('usage-plot')
    .attr('aria-hidden', 'true')
    .children(
      inks.map((ink) => h.i.key(ink).class(ink).attr('data-ink', '')),
      h.canvas.key('canvas').onMount(PaintUsagePlot(drawing)),
    )

export const FollowUsagePointer = Mount.make(
  'FollowUsagePointer',
  {
    args: { variables: Variables },
    paint: (stage: HTMLElement, { variables }) => paintVariables(stage, variables),
  },
  (stage: HTMLElement, _initial, changes) =>
    Effect.gen(function* () {
      const follow = ({ clientX, clientY }: PointerEvent) => {
        const { left, top } = stage.getBoundingClientRect()

        paintVariables(stage, {
          '--usage-x': `${clientX - left}px`,
          '--usage-y': `${clientY - top}px`,
        })
      }

      stage.addEventListener('pointermove', follow)

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => stage.removeEventListener('pointermove', follow)),
      )

      yield* Stream.runForEach(changes, ({ variables }) =>
        Effect.sync(() => paintVariables(stage, variables)),
      )

      return Component.noop
    }),
)
