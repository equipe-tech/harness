import { Schema } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { PanDirection } from '../stage-pan.ts'
import { fitZoom, nextZoom, previousZoom, ZoomStage } from '../zoom-gesture.ts'

const InlineZoomModel = Schema.Struct({
  zoom: Schema.Number,
  command: Schema.Natural,
  pan: Schema.NullOr(PanDirection),
  across: Schema.Boolean,
  down: Schema.Boolean,
})

const InlineZoomMessage = UiSchema.TaggedEnum({
  Zoomed: { zoom: Schema.Number, across: Schema.Boolean, down: Schema.Boolean },
  ClickedZoom: { zoom: Schema.Number },
  ClickedPan: { pan: PanDirection },
  PressedOutside: {},
})

type Message = typeof InlineZoomMessage.Type

const controls = buttonClass({ variant: 'secondary', size: 'xs', iconOnly: true })

const zoomPad = (
  h: Html.H<Message>,
  { zoom, across, down }: typeof InlineZoomModel.Type,
  label: string,
) => {
  const button = (name: string, glyph: IconName, enabled: boolean, message: Message) =>
    h.button
      .class(controls)
      .attrs({ type: 'button', ...namedHint(name) })
      .disabled(!enabled)
      .on('click', message)
      .children(icon(h, glyph))

  const pan = (
    name: string,
    glyph: IconName,
    enabled: boolean,
    direction: typeof PanDirection.Type,
  ) => button(name, glyph, enabled, InlineZoomMessage.ClickedPan({ pan: direction }))

  const larger = nextZoom(zoom)
  const smaller = Math.max(fitZoom, previousZoom(zoom) ?? fitZoom)

  return h.div
    .class('zoom-pad')
    .attrs({ role: 'group', 'aria-label': `${label} controls` })
    .children(
      pan('Move up', 'chevronUp', down, { x: 0, y: -1 }),
      button(
        'Zoom in',
        'zoomIn',
        larger !== undefined,
        InlineZoomMessage.ClickedZoom({ zoom: larger ?? zoom }),
      ),
      pan('Move left', 'chevronLeft', across, { x: -1, y: 0 }),
      button('Reset zoom', 'retry', true, InlineZoomMessage.ClickedZoom({ zoom: fitZoom })),
      pan('Move right', 'chevronRight', across, { x: 1, y: 0 }),
      pan('Move down', 'chevronDown', down, { x: 0, y: 1 }),
      button(
        'Zoom out',
        'zoomOut',
        zoom > fitZoom,
        InlineZoomMessage.ClickedZoom({ zoom: smaller }),
      ),
      h.span
        .class('visually-hidden')
        .attr('role', 'status')
        .children(zoom === fitZoom ? '' : `Zoom ${Math.round(zoom)}%`),
    )
}

export const InlineZoom = Html.component({
  name: 'InlineZoom',
  props: Schema.Struct({ label: Schema.String }),
  slots: ['content'],
  model: InlineZoomModel,
  message: InlineZoomMessage,
}).make({
  init: () => ({ zoom: fitZoom, command: 0, pan: null, across: false, down: false }),
  update: {
    Zoomed: ($, { zoom, across, down }) => $.evolve({ zoom, across, down }),
    ClickedZoom: ($, { zoom }) => $.evolve({ zoom, pan: null, command: (command) => command + 1 }),
    ClickedPan: ($, { pan }) => $.evolve({ pan, command: (command) => command + 1 }),
    PressedOutside: ($) => $.model,
  },
  view: (h, model) => {
    const { zoom, command, pan } = model
    const { label } = h.props

    return h.div.class('inline-zoom').children(
      h.div
        .class('inline-stage')
        .attrs(zoom === fitZoom ? {} : { tabindex: '0', role: 'region', 'aria-label': label })
        .onMount(
          ZoomStage({ zoom, command, pan, ratio: null, inline: true }).pipe(
            Mount.map((change) =>
              change._tag === 'Zoomed'
                ? InlineZoomMessage.Zoomed({
                    zoom: change.zoom,
                    across: change.across,
                    down: change.down,
                  })
                : InlineZoomMessage.PressedOutside(),
            ),
          ),
        )
        .children(h.slots.content),
      zoomPad(h, model, label),
    )
  },
})
