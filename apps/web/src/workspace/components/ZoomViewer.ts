import { Schema } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { namedHint } from '#components/ControlHint'

import { fitZoom, nextZoom, previousZoom, ZoomStage } from '../zoom-gesture.ts'

const ZoomViewerMessage = UiSchema.TaggedEnum({
  ClickedZoom: { zoom: Schema.Number },
  Zoomed: { zoom: Schema.Number },
  PressedOutside: {},
})

const ZoomViewerEvents = UiSchema.TaggedEnum({ PressedOutside: {} })

type H = Html.H<typeof ZoomViewerMessage.Type>

const controls = buttonClass({ variant: 'ghost', size: 'xs' })

const zoomControls = (h: H, zoom: number) => {
  const button = (label: string, text: string, target: number | undefined) =>
    h.button
      .class(controls)
      .attrs({ type: 'button', ...namedHint(label) })
      .disabled(target === undefined)
      .on('click', ZoomViewerMessage.ClickedZoom({ zoom: target ?? zoom }))
      .children(text)

  return h.div.class('zoom-controls').children(
    button('Zoom out', '−', previousZoom(zoom)),
    button('Reset zoom', `${Math.round(zoom)}%`, fitZoom),
    button('Zoom in', '+', nextZoom(zoom)),
    h.span
      .class('visually-hidden')
      .attr('role', 'status')
      .children(`Zoom ${Math.round(zoom)}%`),
  )
}

export const ZoomViewer = Html.component({
  name: 'ZoomViewer',
  props: Schema.Struct({
    label: Schema.String,
    ratio: Schema.optionalKey(Schema.Number),
    bare: Schema.optionalKey(Schema.Literal(true)),
  }),
  slots: ['tools', 'content'],
  model: Schema.Struct({ zoom: Schema.Number, command: Schema.Natural }),
  message: ZoomViewerMessage,
  events: ZoomViewerEvents,
}).make({
  init: () => ({ zoom: fitZoom, command: 0 }),
  update: {
    ClickedZoom: ($, { zoom }) => $.evolve({ zoom, command: (command) => command + 1 }),
    Zoomed: ($, { zoom }) => $.evolve({ zoom }),
    PressedOutside: ($) => $.emit(ZoomViewerEvents.PressedOutside()),
  },
  view: (h, { zoom, command }) => {
    const { label, ratio = null, bare } = h.props

    return h.div.class('zoom-viewer').children(
      !bare && h.div.class('zoom-tools').children(zoomControls(h, zoom), h.slots.tools),
      h.div
        .class('zoom-stage')
        .attrs({ tabindex: '0', role: 'region', 'aria-label': label })
        .onMount(
          ZoomStage({ zoom, command, pan: null, ratio, inline: false }).pipe(
            Mount.map((change) =>
              change._tag === 'Zoomed'
                ? ZoomViewerMessage.Zoomed({ zoom: change.zoom })
                : ZoomViewerMessage.PressedOutside(),
            ),
          ),
        )
        .children(h.slots.content),
    )
  },
})
