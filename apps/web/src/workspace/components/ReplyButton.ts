import { ThreadId } from '@harness/contracts/ids'
import { RepliedResponse } from '@harness/contracts/replied-response'
import { Effect, Schema } from 'effect'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { replyIn } from '../citation-selection.ts'
import { responseOpening } from '../reply-opening.ts'

export type ReplyTo<M> = (reply: {
  readonly thread: ThreadId
  readonly response: RepliedResponse
}) => M

const ReplyButtonProps = Schema.Struct({
  thread: ThreadId,
  sequence: Schema.Natural,
  text: Schema.String,
})

const ReplyButtonMessage = UiSchema.TaggedEnum({
  ClickedReply: {},
  CapturedOpening: { response: RepliedResponse },
})

const CaptureOpening = Command.make(
  'CaptureResponseOpening',
  { args: ReplyButtonProps.fields },
  ({ thread, sequence, text }) =>
    Effect.sync(() => {
      const timeline = [...document.querySelectorAll<HTMLElement>('.timeline')].find(
        ({ dataset }) => dataset['thread'] === thread,
      )

      const opening = responseOpening(timeline && replyIn(timeline, sequence), text)

      return opening === null
        ? Component.noop
        : ReplyButtonMessage.CapturedOpening({ response: { thread, reply: sequence, ...opening } })
    }),
)

export const ReplyButton = Html.component({
  name: 'ReplyButton',
  props: ReplyButtonProps,
  model: Schema.Struct({}),
  message: ReplyButtonMessage,
  events: UiSchema.TaggedEnum({ Replied: { thread: ThreadId, response: RepliedResponse } }),
}).make({
  init: () => ({}),
  update: {
    ClickedReply: ($) => $.run(CaptureOpening.make($.props)),
    CapturedOpening: ($, { response }) =>
      $.emit({ _tag: 'Replied', thread: $.props.thread, response }),
  },
  view: (h) =>
    h.button
      .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }), 'reply-action')
      .attrs({ type: 'button', 'aria-label': 'Reply to this response' })
      .on('click', ReplyButtonMessage.ClickedReply())
      .children(icon(h, 'reply')),
})
