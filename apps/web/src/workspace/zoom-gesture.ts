import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount } from 'effect/ui'

import { dragToPan } from './drag-pan.ts'
import { PanDirection, stagePan } from './stage-pan.ts'
import { releaseFollow } from './timeline-follow.ts'

const lowest = 50
const highest = 800
const steps = [50, 75, 100, 125, 150, 200, 300, 400, 600, 800]
const pinchRate = 0.01
const largestDelta = 50
const gesturePause = 300

export const fitZoom = 100

export const nextZoom = (zoom: number) => steps.find((step) => step > zoom)

export const previousZoom = (zoom: number) => steps.findLast((step) => step < zoom)

export const pinchedZoom = (zoom: number, delta: number) => {
  const bounded = Math.max(-largestDelta, Math.min(largestDelta, delta))

  return Math.max(lowest, Math.min(highest, zoom * Math.exp(-bounded * pinchRate)))
}

type Point = { readonly clientX: number; readonly clientY: number }

type Pinch = Point & { readonly zoom: (current: number) => number; readonly outward: boolean }

const gestureScale = (event: Event) =>
  'scale' in event && typeof event.scale === 'number' ? event.scale : 1

const gesturePoint = (event: Event, element: Element): Point => {
  if (
    'clientX' in event &&
    'clientY' in event &&
    typeof event.clientX === 'number' &&
    typeof event.clientY === 'number'
  ) {
    return { clientX: event.clientX, clientY: event.clientY }
  }

  return centerOf(element)
}

const centerOf = (element: Element): Point => {
  const { left, top, width, height } = element.getBoundingClientRect()

  return { clientX: left + width / 2, clientY: top + height / 2 }
}

const onPinch = (element: HTMLElement, signal: AbortSignal, pinched: (pinch: Pinch) => void) => {
  let scale = 1

  element.addEventListener(
    'wheel',
    (event) => {
      if (!event.ctrlKey) {
        return
      }

      event.preventDefault()

      const { clientX, clientY, deltaY } = event

      pinched({
        clientX,
        clientY,
        outward: deltaY < 0,
        zoom: (current) => pinchedZoom(current, deltaY),
      })
    },
    { passive: false, signal },
  )

  element.addEventListener(
    'gesturestart',
    (event) => {
      event.preventDefault()

      scale = 1
    },
    { signal },
  )

  element.addEventListener(
    'gesturechange',
    (event) => {
      event.preventDefault()

      const next = gestureScale(event)
      const change = next / scale

      scale = next

      pinched({
        ...gesturePoint(event, element),
        outward: change > 1,
        zoom: (current) => Math.max(lowest, Math.min(highest, current * change)),
      })
    },
    { signal },
  )
}

const listeners = Effect.acquireRelease(
  Effect.sync(() => new AbortController()),
  (controller) => Effect.sync(() => controller.abort()),
)

export const PinchOpen = Mount.makeStream('PinchOpen', {}, (element: HTMLElement) =>
  Stream.callback<true>((queue) =>
    Effect.gen(function* () {
      const { signal } = yield* listeners
      let last = Number.NEGATIVE_INFINITY
      let opened = false

      onPinch(element, signal, ({ outward }) => {
        const now = performance.now()

        opened &&= now - last < gesturePause

        last = now

        if (outward && !opened) {
          opened = true

          Queue.offerUnsafe(queue, true)
        }
      })
    }),
  ),
)

type StageView = { readonly zoom: number; readonly across: boolean; readonly down: boolean }

type StageChange = ({ readonly _tag: 'Zoomed' } & StageView) | { readonly _tag: 'PressedOutside' }

const mediaSize = (stage: HTMLElement) => {
  const image = stage.querySelector('img')
  const video = stage.querySelector('video')

  return {
    width: image?.naturalWidth ?? video?.videoWidth ?? 0,
    height: image?.naturalHeight ?? video?.videoHeight ?? 0,
  }
}

const holdFit = (stage: HTMLElement) => {
  const width = stage.firstElementChild?.getBoundingClientRect().width ?? stage.clientWidth
  const timeline = stage.closest('.timeline')

  stage.style.setProperty('--fit-width', `${width}px`)

  stage.style.setProperty('--fit-height', `${stage.clientHeight}px`)

  stage.toggleAttribute('data-zoomed', true)

  if (timeline !== null) {
    releaseFollow(timeline)
  }
}

const keepPoint = (stage: HTMLElement, point: Point, resize: () => void) => {
  const content = stage.firstElementChild
  const before = content?.getBoundingClientRect()

  resize()

  if (!content || !before || before.width === 0 || before.height === 0) {
    return
  }

  const after = content.getBoundingClientRect()
  const x = (point.clientX - before.left) / before.width
  const y = (point.clientY - before.top) / before.height

  stage.scrollLeft += after.left + x * after.width - point.clientX

  stage.scrollTop += after.top + y * after.height - point.clientY
}

const zoomStage = (stage: HTMLElement, inline: boolean, report: (view: StageView) => void) => {
  let zoom = fitZoom
  let reported = fitZoom

  const resize = (next: number) => {
    if (inline && zoom === fitZoom && next > fitZoom) {
      holdFit(stage)
    }

    zoom = next

    if (inline && zoom === fitZoom) {
      stage.removeAttribute('data-zoomed')
    }

    stage.style.setProperty('--zoom', String(zoom / 100))
  }

  const show = (next: number, point = centerOf(stage)) => {
    keepPoint(stage, point, () => resize(inline ? Math.max(fitZoom, next) : next))

    if (Math.round(zoom) !== reported) {
      reported = Math.round(zoom)

      report({
        zoom: reported,
        across: stage.scrollWidth > stage.clientWidth,
        down: stage.scrollHeight > stage.clientHeight,
      })
    }
  }

  return { show, current: () => zoom }
}

const keyZoom = (key: string, zoom: number) => {
  switch (key) {
    case '+':
    case '=':
      return nextZoom(zoom)
    case '-':
      return previousZoom(zoom)
    case '0':
      return fitZoom
    default:
      return undefined
  }
}

export const ZoomStage = Mount.makeStream(
  'ZoomStage',
  {
    args: {
      zoom: Schema.Number,
      command: Schema.Natural,
      pan: Schema.NullOr(PanDirection),
      ratio: Schema.NullOr(Schema.Number),
      inline: Schema.Boolean,
    },
  },
  (stage: HTMLElement, initial, changes) =>
    Stream.callback<StageChange>((queue) =>
      Effect.gen(function* () {
        const { signal } = yield* listeners

        const { show, current } = zoomStage(stage, initial.inline, (view) =>
          Queue.offerUnsafe(queue, { _tag: 'Zoomed', ...view }),
        )

        const measure = (ratio: number | null) => {
          if (ratio !== null) {
            stage.style.setProperty('--ratio', String(ratio))

            return
          }

          const { width, height } = mediaSize(stage)

          if (width > 0 && height > 0) {
            stage.style.setProperty('--ratio', String(width / height))

            stage.style.setProperty('--natural', `${width}px`)
          }
        }

        let { command, ratio } = initial

        measure(ratio)

        for (const event of ['load', 'loadedmetadata']) {
          stage.addEventListener(event, () => measure(ratio), { capture: true, signal })
        }

        onPinch(stage, signal, (pinch) => show(pinch.zoom(current()), pinch))

        dragToPan(stage, signal)

        const pan = stagePan(stage, signal)

        if (initial.inline) {
          let width = stage.offsetWidth

          const resizes = new ResizeObserver(() => {
            if (stage.offsetWidth !== width) {
              width = stage.offsetWidth

              show(fitZoom)
            }
          })

          resizes.observe(stage)

          signal.addEventListener('abort', () => resizes.disconnect())
        }

        stage.addEventListener(
          'keydown',
          (event) => {
            const plain = !event.metaKey && !event.ctrlKey && !event.altKey
            const zoom = plain ? keyZoom(event.key, current()) : undefined

            if (zoom !== undefined) {
              event.preventDefault()

              show(zoom)
            }
          },
          { signal },
        )

        stage.addEventListener(
          'click',
          ({ target }) => {
            if (target === stage) {
              Queue.offerUnsafe(queue, { _tag: 'PressedOutside' })
            }
          },
          { signal },
        )

        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            ratio = next.ratio

            measure(ratio)

            if (next.command !== command) {
              command = next.command

              if (next.pan === null) {
                show(next.zoom)
              } else {
                pan(next.pan)
              }
            }
          }),
        ).pipe(Effect.forkScoped)
      }),
    ),
)
