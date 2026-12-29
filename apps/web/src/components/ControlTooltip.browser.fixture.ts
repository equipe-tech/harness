import { Effect, Layer, Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { BrowserHost, Html, HtmlSubscription } from 'effect/ui/html'
import { Popover } from 'effect/ui/kit'

import { buttonClass } from './Button.ts'
import { describedHint } from './ControlHint.ts'
import { ControlTooltip } from './ControlTooltip.ts'
import { dialogFrame } from './DialogFrame.ts'

const Message = UiSchema.TaggedEnum({
  ChangedPopover: { open: Schema.Boolean },
  ChangedDialog: { open: Schema.Boolean },
  PressedEscape: {},
})

const look = buttonClass({ variant: 'ghost', iconOnly: true })

const step = 'ArrowDown'

const Fixture = Html.component({
  name: 'ControlTooltipFixture',
  model: Schema.Struct({
    open: Schema.Boolean,
    dialog: Schema.Boolean,
    escapes: Schema.Number,
  }),
  message: Message,
}).make({
  init: () => ({ open: false, dialog: false, escapes: 0 }),
  update: {
    ChangedPopover: ($, { open }) => $.evolve({ open }),
    ChangedDialog: ($, { open }) => $.evolve({ dialog: open }),
    PressedEscape: ($) => $.evolve({ escapes: (escapes) => escapes + 1 }),
  },
  subscriptions: () => [
    HtmlSubscription.shortcuts([{ key: 'Escape', message: Message.PressedEscape() }]),
  ],
  view: (h, { open, dialog, escapes }) =>
    h.main.attr('data-escapes', String(escapes)).children(
      h.button
        .id('next')
        .class(look)
        .attrs({
          type: 'button',
          'aria-label': 'Next in queue',
          'aria-keyshortcuts': `Alt+Shift+${step}`,
        }),
      h.button
        .id('held')
        .class(look)
        .attrs({ type: 'button', 'aria-label': 'Complete Docs', ...describedHint('Run is open') })
        .disabled(true),
      Popover(h, {
        props: { open },
        onEmit: {
          RequestedOpen: () => Message.ChangedPopover({ open: true }),
          RequestedClose: () => Message.ChangedPopover({ open: false }),
          Settled: () => undefined,
        },
        view: (popover) =>
          popover.trigger({ element: h.button.class(look).attr('aria-label', 'Options') }),
      }),
      h.button
        .id('open-dialog')
        .attr('type', 'button')
        .on('click', Message.ChangedDialog({ open: true }))
        .children('Edit'),
      dialogFrame(h, {
        key: 'dialog',
        open: dialog,
        closed: Message.ChangedDialog({ open: false }),
        popup: (parts) =>
          parts
            .popup(h.div.class('dialog'))
            .children(
              parts.title(h.h2).children('Edit group'),
              h.input.attrs({ id: 'name', 'aria-label': 'Name' }),
              parts.close(h.button.id('close').class(look)).attr('aria-label', 'Close dialog'),
            ),
      }),
      ControlTooltip(h, {}),
    ),
})

BrowserHost.mount(Fixture, {}, document.body).pipe(Layer.launch, Effect.runFork)
