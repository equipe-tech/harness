import { Effect, Schema } from 'effect'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { CopyText } from '../thread-organization.ts'

export const CopyButtonMessage = UiSchema.TaggedEnum({
  ClickedCopy: {},
  SettledCopy: { copy: Schema.Number, copied: Schema.Boolean },
  ElapsedCopyNotice: { copy: Schema.Number },
})

const copyNotice = '1400 millis'

export const HideCopyNotice = Command.make(
  'workspace/HideCopyNotice',
  { args: { copy: Schema.Number } },
  ({ copy }) =>
    Effect.sleep(copyNotice).pipe(Effect.as(CopyButtonMessage.ElapsedCopyNotice({ copy }))),
)

const CopyNotice = Schema.Literals(['Idle', 'Copied', 'Failed'])

type CopyNotice = typeof CopyNotice.Type

const copyLabels = { Idle: 'Copy', Copied: 'Copied', Failed: 'Copy failed' } as const

const noticeIcons = { Idle: 'copy', Copied: 'check', Failed: 'alert' } as const

const labelledButton = <M>(h: Html.H<M>, label: string, notice: CopyNotice, clicked: M) =>
  h.span
    .class('copy-action')
    .attr('data-notice', notice === 'Idle' ? undefined : notice)
    .children(
      h.button
        .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
        .attrs({ type: 'button', 'aria-label': label })
        .on('click', clicked)
        .children(icon(h, noticeIcons[notice])),
      h.span
        .class('visually-hidden')
        .attr('role', 'status')
        .children(notice === 'Idle' ? '' : copyLabels[notice]),
    )

export const CopyButtonNoDeps = Html.component({
  name: 'CopyButton',
  props: Schema.Struct({
    text: Schema.String,
    label: Schema.optionalKey(Schema.String),
    caption: Schema.optionalKey(Schema.String),
  }),
  model: Schema.Struct({ copy: Schema.Number, notice: CopyNotice }),
  message: CopyButtonMessage,
}).make({
  init: () => ({ copy: 0, notice: 'Idle' }),
  update: {
    ClickedCopy: ($) => {
      const copy = $.model.copy + 1

      return $.evolve({ copy, notice: 'Idle' }).run(
        CopyText.make({ text: $.props.text }).pipe(
          Command.match({
            onSuccess: () => CopyButtonMessage.SettledCopy({ copy, copied: true }),
            onFailure: () => CopyButtonMessage.SettledCopy({ copy, copied: false }),
          }),
        ),
      )
    },
    SettledCopy: ($, { copy, copied }) =>
      copy === $.model.copy
        ? $.evolve({ notice: copied ? 'Copied' : 'Failed' }).run(HideCopyNotice.make({ copy }))
        : $.model,
    ElapsedCopyNotice: ($, { copy }) =>
      copy === $.model.copy ? $.evolve({ notice: 'Idle' }) : $.model,
  },
  view: (h, { notice }) => {
    const { label, caption } = h.props
    const clicked = CopyButtonMessage.ClickedCopy()

    return label === undefined
      ? h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs' }))
          .attrs({ type: 'button', 'aria-live': 'polite' })
          .on('click', clicked)
          .children(notice === 'Idle' ? (caption ?? copyLabels.Idle) : copyLabels[notice])
      : labelledButton(h, label, notice, clicked)
  },
})

export const CopyButton = CopyButtonNoDeps.pipe(Component.provide(CopyText.layer))
