import { ThreadId } from '@harness/contracts/ids'
import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { ReadAloud, ReadAloudMessage, sameTarget } from './ReadAloud.ts'

const labels = {
  Starting: 'Stop reading',
  Playing: 'Stop reading',
  Paused: 'Resume reading',
} as const

export const ReadAloudButton = Html.component({
  name: 'ReadAloudButton',
  props: Schema.Struct({ thread: ThreadId, entry: Schema.Number, reply: Schema.String }),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({ ClickedRead: {} }),
  reads: { aloud: { provider: ReadAloud, optional: true } },
}).make({
  init: () => ({}),
  update: {
    ClickedRead: ($) => $.send(ReadAloud, ReadAloudMessage.ToggledReading($.props)),
  },
  view: (h) => {
    const { aloud } = h.reads
    const reading = aloud?.reading && sameTarget(aloud.reading, h.props) ? aloud.reading : null

    if (aloud === undefined || h.props.reply.trim() === '') {
      return h.span.attr('hidden', '')
    }

    return h.span
      .class('copy-action')
      .attr('data-notice', reading ? 'Reading' : undefined)
      .children(
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
          .attrs({ type: 'button', 'aria-label': reading ? labels[reading.status] : 'Read aloud' })
          .on('click', { _tag: 'ClickedRead' })
          .children(icon(h, 'speaker')),
      )
  },
})
