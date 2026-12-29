import { Effect, Schema } from 'effect'
import { Command, Mount, Subscription, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Positioning } from 'effect/ui/kit'

import { badgeClass } from './Badge.ts'
import { ControlHint, controlSignals, hintedControls } from './HintedControls.ts'

export const ControlTooltipMessage = UiSchema.TaggedEnum({
  ...controlSignals,
  ElapsedHoverDelay: {},
  ElapsedNeighborWindow: {},
  PlacedTooltip: { placement: Positioning.Placement },
})

export const WaitForHover = Command.make('components/WaitForHover', {}, () =>
  Effect.as(Effect.sleep('600 millis'), ControlTooltipMessage.ElapsedHoverDelay()),
)

export const WaitForNeighbor = Command.make('components/WaitForNeighbor', {}, () =>
  Effect.as(Effect.sleep('400 millis'), ControlTooltipMessage.ElapsedNeighborWindow()),
)

const keyBadge = badgeClass({ size: 'sm', glyph: true })

const keyGlyphs = new Map([
  ['ArrowUp', '↑'],
  ['ArrowDown', '↓'],
  ['ArrowLeft', '←'],
  ['ArrowRight', '→'],
  ['Meta', '⌘'],
  ['Control', 'Ctrl'],
])

const stopWaiting = [Command.interrupt(WaitForHover), Command.interrupt(WaitForNeighbor)] as const

const trackControl = (anchor: string) =>
  Positioning.TrackPosition(
    Positioning.trackArgs(
      { anchor, sideOffset: 6, collisionPadding: 8 },
      { side: 'top', anchorSelector: '' },
    ),
  ).pipe(Mount.map((placement) => ControlTooltipMessage.PlacedTooltip({ placement })))

export const ControlTooltip = Html.component({
  name: 'ControlTooltip',
  model: Schema.Struct({
    waiting: Schema.NullOr(ControlHint),
    shown: Schema.NullOr(ControlHint),
    neighborly: Schema.Boolean,
    placement: Schema.NullOr(Positioning.Placement),
  }),
  message: ControlTooltipMessage,
  restore: false,
}).make({
  init: () => ({ waiting: null, shown: null, neighborly: false, placement: null }),
  update: {
    HoveredControl: ($, { hint }) =>
      $.model.shown !== null || $.model.neighborly
        ? $.evolve({ waiting: null, shown: hint, neighborly: false }).run(...stopWaiting)
        : $.evolve({ waiting: hint }).run(...stopWaiting, WaitForHover.make()),
    FocusedControl: ($, { hint }) =>
      $.evolve({ waiting: null, shown: hint, neighborly: false }).run(...stopWaiting),
    LeftControl: ($) =>
      $.model.shown === null
        ? $.evolve({ waiting: null }).run(Command.interrupt(WaitForHover))
        : $.evolve({ waiting: null, shown: null, neighborly: true }).run(WaitForNeighbor.make()),
    DismissedTooltip: ($) =>
      $.evolve({ waiting: null, shown: null, neighborly: false }).run(...stopWaiting),
    ElapsedHoverDelay: ($) =>
      $.model.waiting === null ? $.model : $.evolve({ waiting: null, shown: $.model.waiting }),
    ElapsedNeighborWindow: ($) => $.evolve({ neighborly: false }),
    PlacedTooltip: ($, { placement }) => $.evolve({ placement }),
  },
  subscriptions: () => [Subscription.make('hinted-controls', hintedControls)],
  view: (h, { shown, placement }) => {
    const positioner = h.div
      .class('control-tooltip-positioner')
      .attr('aria-hidden', 'true')
      .popover('manual', shown !== null)

    if (shown === null) {
      return positioner
    }

    return positioner
      .attrs({
        'data-anchor-hidden': placement?.anchorHidden === true ? '' : undefined,
        'data-side': placement?.side,
        'data-reachable': shown.disabled ? '' : undefined,
      })
      .onMount(trackControl(shown.anchor))
      .children(
        h.div.class('control-tooltip').children(
          shown.text,
          shown.keys.length > 0 &&
            h.span.class('keys').children(
              shown.keys.map((key) =>
                h.kbd
                  .key(key)
                  .class(keyBadge)
                  .children(keyGlyphs.get(key) ?? key),
              ),
            ),
        ),
      )
  },
})
