import { Match, Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { runVisualPage } from '../visual-page-frame.ts'
import type { PageEvent } from '../visual-page-frame.ts'

const VisualPageProps = Schema.Struct({
  html: Schema.String,
  width: Schema.NullOr(Schema.Number),
  title: Schema.String,
})

const RunPage = Mount.makeStream(
  'RunPage',
  { args: { html: Schema.String, width: Schema.NullOr(Schema.Number) } },
  (frame: HTMLIFrameElement, _initial, changes) =>
    changes.pipe(Stream.switchMap((page) => runVisualPage(frame, page))),
)

const VisualPageMessage = UiSchema.TaggedEnum({
  OpenedPage: {},
  FailedPage: {},
  AnsweredPage: { text: Schema.String },
})

const VisualPageEvents = UiSchema.TaggedEnum({ Answered: { text: Schema.String } })

const pageMessage = Match.typeTags<PageEvent>()({
  Opened: () => VisualPageMessage.OpenedPage(),
  Failed: () => VisualPageMessage.FailedPage(),
  Answered: ({ text }) => VisualPageMessage.AnsweredPage({ text }),
})

export const VisualPage = Html.component({
  name: 'VisualPage',
  props: VisualPageProps,
  model: Schema.Struct({ status: Schema.Literals(['Opening', 'Open', 'Failed']) }),
  message: VisualPageMessage,
  events: VisualPageEvents,
}).make({
  init: () => ({ status: 'Opening' }),
  update: {
    OpenedPage: ($) => $.evolve({ status: 'Open' }),
    FailedPage: ($) => $.evolve({ status: 'Failed' }),
    AnsweredPage: ($, { text }) => $.emit(VisualPageEvents.Answered({ text })),
  },
  view: (h, { status }) => {
    const { html, width, title } = h.props

    return h.div
      .class('visual-page')
      .attr('data-thread-find-ignore', '')
      .children(
        h.div
          .class('visual-page-box')
          .attr('data-status', status)
          .children(
            h.iframe
              .attrs({
                title: title === '' ? 'Interactive page' : title,
                sandbox: 'allow-scripts',
                referrerpolicy: 'no-referrer',
              })
              .onMount(RunPage({ html, width }).pipe(Mount.map(pageMessage))),
          ),
        status === 'Failed' &&
          h.p
            .class('visual-page-notice')
            .attr('role', 'status')
            .children('This page stopped because of an error.'),
      )
  },
})
