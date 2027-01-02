import { Effect, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'

import { markupColors, MarkupColor, MarkupStroke, MarkupTool } from './image-markup.ts'
import {
  addStrokePoint,
  arrowPath,
  openStrokePath,
  startStroke,
  strokeBounds,
} from './markup-stroke.ts'
import { pressMoves } from './press-pointer.ts'
import { isElement } from './reference-drag.ts'
import { shortcutLetter } from './shortcut-letter.ts'

const namespace = 'http://www.w3.org/2000/svg'
const strokeScreenWidth = 4

const SurfaceEvent = UiSchema.TaggedEnum({
  Pressed: {
    x: Schema.Number,
    y: Schema.Number,
    scale: Schema.Number,
    arrow: Schema.NullOr(Schema.Number),
  },
  Started: {},
  Finished: { stroke: Schema.NullOr(MarkupStroke) },
})

type SurfaceEvent = typeof SurfaceEvent.Type

type SurfaceTools = {
  readonly tool: MarkupTool
  readonly color: MarkupColor
  readonly saving: boolean
}

type Press = {
  readonly pointerId: number
  readonly pointerType: string
  readonly tool: 'Draw' | 'Arrow'
  readonly color: string
  readonly width: number
  readonly geometry: ReturnType<typeof startStroke>
  readonly closed: Array<string>
  readonly group: SVGGElement
  path: SVGPathElement
}

const surfacePoint = (surface: SVGSVGElement, { clientX, clientY }: PointerEvent) => {
  const { left, top, width } = surface.getBoundingClientRect()
  const scale = surface.viewBox.baseVal.width / width
  const rounded = (distance: number) => Math.round(distance * scale * 10) / 10

  return { point: { x: rounded(clientX - left), y: rounded(clientY - top) }, scale }
}

const strokePath = (group: SVGGElement) => {
  const path = group.ownerDocument.createElementNS(namespace, 'path')

  group.append(path)

  return path
}

const startPress = (
  surface: SVGSVGElement,
  event: PointerEvent,
  tool: Press['tool'],
  color: string,
): Press => {
  const { point, scale } = surfacePoint(surface, event)
  const width = strokeScreenWidth * scale
  const group = surface.ownerDocument.createElementNS(namespace, 'g')

  group.setAttribute('stroke', color)

  group.setAttribute('stroke-width', String(width))

  surface.querySelector('[data-live-stroke]')?.append(group)

  return {
    pointerId: event.pointerId,
    pointerType: event.pointerType,
    tool,
    color,
    width,
    geometry: startStroke(point),
    closed: [],
    group,
    path: strokePath(group),
  }
}

const arrowTo = (surface: SVGSVGElement, press: Press, event: PointerEvent) =>
  arrowPath(
    press.geometry.start,
    surfacePoint(surface, event).point,
    press.width,
    surface.viewBox.baseVal,
  )

const extendPress = (surface: SVGSVGElement, press: Press, event: PointerEvent) => {
  if (press.tool === 'Arrow') {
    press.path.setAttribute('d', arrowTo(surface, press, event) ?? '')

    return
  }

  const closed = addStrokePoint(press.geometry, surfacePoint(surface, event).point)

  if (closed !== undefined) {
    press.path.setAttribute('d', closed)

    press.closed.push(closed)

    press.path = strokePath(press.group)
  }

  press.path.setAttribute('d', openStrokePath(press.geometry))
}

const finishedPress = (
  surface: SVGSVGElement,
  press: Press,
  event: PointerEvent,
): MarkupStroke | null => {
  const { color, width, geometry, closed } = press

  if (press.tool === 'Arrow') {
    const path = event.type === 'pointerup' ? arrowTo(surface, press, event) : undefined

    return path === undefined ? null : MarkupStroke.Arrow({ color, width, path })
  }

  return geometry.count < 2
    ? null
    : MarkupStroke.Draw({
        color,
        width,
        path: [...closed, openStrokePath(geometry)].join(' '),
        bounds: strokeBounds(geometry, width),
      })
}

const pressedArrow = ({ target }: PointerEvent) => {
  const arrow = isElement(target) ? target.getAttribute('data-arrow') : null

  return arrow === null ? null : Number(arrow)
}

const listenToSurface = (
  surface: SVGSVGElement,
  tools: () => SurfaceTools,
  send: (event: SurfaceEvent) => void,
  signal: AbortSignal,
) => {
  const belongs = pressMoves(surface, signal)
  let press: Press | undefined
  const drawn = new Set<SVGGElement>()

  surface.addEventListener('mousedown', (event) => event.preventDefault(), { signal })

  surface.addEventListener(
    'pointerdown',
    (event) => {
      const { tool, color, saving } = tools()

      if (event.button !== 0 || saving || press !== undefined) {
        return
      }

      event.preventDefault()

      if (tool === 'Erase' || tool === 'Text') {
        const { point, scale } = surfacePoint(surface, event)

        send(SurfaceEvent.Pressed({ ...point, scale, arrow: pressedArrow(event) }))

        return
      }

      surface.setPointerCapture(event.pointerId)

      press = startPress(surface, event, tool, markupColors[color])

      send(SurfaceEvent.Started())
    },
    { signal },
  )

  surface.addEventListener(
    'pointermove',
    (event) => {
      if (press !== undefined && belongs(press, event)) {
        extendPress(surface, press, event)
      }
    },
    { signal },
  )

  for (const end of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
    surface.addEventListener(
      end,
      (event) => {
        if (press?.pointerId !== event.pointerId) {
          return
        }

        const finished = press
        const stroke = finishedPress(surface, finished, event)

        press = undefined

        if (stroke === null) {
          finished.group.remove()
        } else {
          drawn.add(finished.group)
        }

        send(SurfaceEvent.Finished({ stroke }))
      },
      { signal },
    )
  }

  return () => {
    for (const group of drawn) {
      group.remove()
    }

    drawn.clear()
  }
}

const listeners = Effect.acquireRelease(
  Effect.sync(() => new AbortController()),
  (controller) => Effect.sync(() => controller.abort()),
)

export const MarkupSurface = Mount.makeStream(
  'MarkupSurface',
  {
    args: {
      tool: MarkupTool,
      color: MarkupColor,
      saving: Schema.Boolean,
      revision: Schema.Natural,
    },
  },
  (surface: SVGSVGElement, initial, changes) =>
    Stream.callback<SurfaceEvent>((queue) =>
      Effect.gen(function* () {
        const { signal } = yield* listeners
        let tools: SurfaceTools = initial

        const clearDrawn = listenToSurface(
          surface,
          () => tools,
          (event) => Queue.offerUnsafe(queue, event),
          signal,
        )

        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            tools = next

            clearDrawn()
          }),
        ).pipe(Effect.forkScoped)
      }),
    ),
)

const MarkupKey = UiSchema.TaggedEnum({
  Undo: {},
  Done: {},
  Tool: { tool: MarkupTool },
})

const toolLetters = new Map<string | undefined, MarkupTool>([
  ['d', 'Draw'],
  ['a', 'Arrow'],
  ['t', 'Text'],
  ['e', 'Erase'],
])

const tagOf = ({ target }: KeyboardEvent) => (isElement(target) ? target.tagName : '')

const undoes = (event: KeyboardEvent) => {
  const mac = /mac|iphone|ipad/iu.test(navigator.userAgent)
  const [command, other] = mac ? [event.metaKey, event.ctrlKey] : [event.ctrlKey, event.metaKey]

  return command && !other && !event.altKey && !event.shiftKey && shortcutLetter(event) === 'z'
}

const isModified = ({ metaKey, ctrlKey, altKey, shiftKey }: KeyboardEvent) =>
  metaKey || ctrlKey || altKey || shiftKey

const isTyped = (event: KeyboardEvent) =>
  event.defaultPrevented || event.isComposing || tagOf(event) === 'INPUT'

const markupKey = (event: KeyboardEvent): typeof MarkupKey.Type | undefined => {
  if (isTyped(event)) {
    return undefined
  }

  if (undoes(event)) {
    return MarkupKey.Undo()
  }

  if (isModified(event)) {
    return undefined
  }

  if (event.key === 'Enter') {
    return tagOf(event) === 'BUTTON' ? undefined : MarkupKey.Done()
  }

  const tool = toolLetters.get(shortcutLetter(event))

  return tool && MarkupKey.Tool({ tool })
}

export const MarkupKeys = Mount.makeStream('MarkupKeys', {}, (node: HTMLElement) =>
  Stream.callback<typeof MarkupKey.Type>((queue) =>
    Effect.gen(function* () {
      const { signal } = yield* listeners

      node.ownerDocument.addEventListener(
        'keydown',
        (event) => {
          const key = markupKey(event)

          if (key !== undefined) {
            event.preventDefault()

            Queue.offerUnsafe(queue, key)
          }
        },
        { signal },
      )
    }),
  ),
)

export const MarkupImage = Mount.makeStream(
  'MarkupImage',
  { args: { file: Schema.instanceOf(File) } },
  (image: HTMLImageElement, { file }) =>
    Stream.callback<{ readonly width: number; readonly height: number }>((queue) =>
      Effect.gen(function* () {
        const { signal } = yield* listeners

        const url = yield* Effect.acquireRelease(
          Effect.sync(() => URL.createObjectURL(file)),
          (created) => Effect.sync(() => URL.revokeObjectURL(created)),
        )

        image.addEventListener(
          'load',
          () => {
            const { naturalWidth: width, naturalHeight: height } = image

            if (width > 0 && height > 0) {
              Queue.offerUnsafe(queue, { width, height })
            }
          },
          { signal },
        )

        image.src = url
      }),
    ),
)
