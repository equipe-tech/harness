import { DecisionScope } from '@harness/contracts/project-decisions'
import type { DecisionUpdate } from '@harness/contracts/project-decisions'
import { Schema } from 'effect'
import type { Component } from 'effect/ui'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'

import { ThreadDecisions, ThreadDecisionsMessage } from './ThreadDecisions.ts'

const DecisionNoticeMessage = UiSchema.TaggedEnum({
  ClickedDismiss: { number: Schema.Natural, version: Schema.NonEmptyString },
})

type Session = Component.Shared.Value<typeof ThreadDecisions>

const currentNotice = (session: Session | undefined) => {
  const view = session?.view

  if (!session?.live || session.refreshing || !view) {
    return undefined
  }

  const notice = view.notices?.[0]

  return notice && { ...notice, version: view.version }
}

const acknowledges = (request: DecisionUpdate | null | undefined, number: number) =>
  request?.change._tag === 'Acknowledge' && request.change.number === number

export const DecisionNotice = Html.component({
  name: 'DecisionNotice',
  props: DecisionScope,
  model: Schema.Undefined,
  message: DecisionNoticeMessage,
  reads: { session: { provider: ThreadDecisions, optional: true } },
  restore: false,
}).make({
  init: () => undefined,
  update: {
    ClickedDismiss: ($, { number, version }) =>
      $.send(
        ThreadDecisions,
        ThreadDecisionsMessage.RequestedChange({
          request: { ...$.props, version, change: { _tag: 'Acknowledge', number } },
        }),
      ),
  },
  view: (h) => {
    const { session } = h.reads
    const notice = currentNotice(session)

    if (!notice) {
      return h.div.class('visually-hidden').children(h.div.attr('role', 'status'))
    }

    const { number, replacement, version } = notice

    const text =
      replacement === null
        ? `Project decision D${number} was retired.`
        : `Project decision D${number} was replaced by D${replacement}.`

    const dismissing = acknowledges(session?.pending, number)
    const failed = acknowledges(session?.failure?.request, number)

    return h.div.class('composer-notice', 'decision-notice').children(
      h.div
        .class('decision-notice-text')
        .attr('role', 'status')
        .children(
          text,
          failed &&
            h.span.class('decision-notice-error').children('Could not dismiss this notice.'),
        ),
      h.button
        .class(buttonClass({ variant: 'ghost', size: 'xs' }))
        .attrs({ type: 'button', 'aria-label': `Dismiss notice for D${number}` })
        .disabled(!!session?.pending)
        .on('click', DecisionNoticeMessage.ClickedDismiss({ number, version }))
        .children(dismissing ? 'Dismissing…' : 'Dismiss'),
    )
  },
})
