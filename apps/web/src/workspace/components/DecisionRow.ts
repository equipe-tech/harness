import type {
  DecisionProposal,
  ProjectDecision,
  ProjectDecisions,
} from '@harness/contracts/project-decisions'
import { Schema } from 'effect'
import type { Component } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import {
  decisionAlternative,
  decisionAppliesWhen,
  decisionCondition,
  decisionStatus,
} from '../decision-index.ts'
import { decisionCard } from './DecisionCard.ts'
import {
  changeFor,
  decisionAction as action,
  DecisionEdit,
  decisionEditor,
  decisionFeedback,
  DecisionItem,
  DecisionRowMessage,
} from './DecisionEditor.ts'
import type { DecisionHtml as H, DecisionSession as Session } from './DecisionEditor.ts'
import { decisionReference, ThreadDecisions, ThreadDecisionsMessage } from './ThreadDecisions.ts'
import { threadAnchor, ThreadTargets } from './ThreadLink.ts'

const DecisionRowProps = Schema.Struct({ item: DecisionItem })

const DecisionRowModel = Schema.Struct({
  expanded: Schema.Boolean,
  edit: Schema.NullOr(DecisionEdit),
})

const DecisionRowDef = Html.component({
  name: 'DecisionRow',
  props: DecisionRowProps,
  model: DecisionRowModel,
  message: DecisionRowMessage,
  restore: false,
  reads: {
    session: { provider: ThreadDecisions, optional: true },
    targets: { provider: ThreadTargets, optional: true },
  },
})

type Targets = Component.Shared.Value<typeof ThreadTargets>

const submitted = DecisionRowDef.update('SubmittedChange', ($, { dismiss, version }) => {
  const { edit } = $.model
  const { item } = $.props
  const session = $.reads.session
  const view = session?.view

  if (!view || view.version !== version || (edit && edit.version !== version)) {
    return $.model
  }

  const change = changeFor(item, edit, dismiss)

  if (!change || session.pending || session.refreshing) {
    return $.model
  }

  const { project, thread } = view

  return $.send(
    ThreadDecisions,
    ThreadDecisionsMessage.RequestedChange({
      request: { project, thread, version, change },
    }),
  )
})

const activeActions = (h: H, busy: boolean, canAsk: boolean) =>
  h.div
    .class('decision-actions')
    .children(
      action(h, 'Change…', DecisionRowMessage.StartedEdit({ retire: false }), busy),
      action(h, 'Ask about it', DecisionRowMessage.ClickedReference(), !canAsk),
      action(h, 'Retire…', DecisionRowMessage.StartedEdit({ retire: true }), busy, 'ghost'),
    )

const sourceOf = (h: H, { source }: ProjectDecision, targets: Targets | undefined) => {
  if (!source) {
    return 'Project decision'
  }

  if (targets?.from === source.thread) {
    return 'This thread'
  }

  const target = targets?.threads[source.thread]

  return target?.reachable
    ? threadAnchor(h, source.thread, DecisionRowMessage.ClickedOrigin()).children(target.title)
    : (target?.title ?? 'Another thread')
}

const recorded = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

const details = (h: H, item: ProjectDecision, targets: Targets | undefined) => [
  item.why && h.p.class('decision-reason').children(item.why),
  h.div
    .class('decision-origin')
    .children(
      sourceOf(h, item, targets),
      item.source && ` · #${item.source.sequence}`,
      ` · ${recorded.format(item.at)}`,
    ),
]

const rowHeader = (
  h: H,
  item: ProjectDecision,
  view: ProjectDecisions,
  expanded: boolean,
  canAsk: boolean,
) => {
  const note = decisionAlternative(item, view)
  const condition = decisionCondition(item, view)
  const state = decisionStatus(item, view)
  const ask = `Reference D${item.number} in your message`

  return h.div.class('decision-heading').children(
    h.button
      .class('decision-disclosure')
      .attrs({ type: 'button', 'aria-expanded': expanded ? 'true' : 'false' })
      .on('click', DecisionRowMessage.ToggledDetails())
      .children(
        icon(h, 'branch'),
        h.span
          .class('decision-body')
          .children(
            state && h.span.class('decision-state').children(state),
            h.span.class('decision-choice').children(item.choice),
            condition && h.span.class('decision-alternative').children(condition),
            note && h.span.class('decision-alternative').children(note),
          ),
        icon(h, expanded ? 'chevronDown' : 'chevronRight'),
      ),
    h.button
      .class('decision-number')
      .attrs({ type: 'button', 'aria-label': ask, title: ask })
      .disabled(!canAsk)
      .on('click', DecisionRowMessage.ClickedReference())
      .children(`D${item.number}`),
  )
}

const actions = (
  h: H,
  item: ProjectDecision,
  session: Session,
  edit: DecisionEdit | null,
  canAsk: boolean,
) => {
  if (edit) {
    return decisionEditor(h, item, edit, session)
  }

  const busy = session.pending !== null || session.refreshing

  return item.retired
    ? action(h, 'Forget…', DecisionRowMessage.StartedEdit({ retire: true }), busy, 'ghost')
    : activeActions(h, busy, canAsk)
}

const DecisionRow = DecisionRowDef.make({
  init: () => ({ expanded: false, edit: null }),
  update: {
    ToggledDetails: ($) => $.evolve({ expanded: !$.model.expanded }),
    StartedEdit: ($, { retire }) => {
      const session = $.reads.session
      const { choice, instead, why } = $.props.item

      if (!session?.view || session.pending || session.refreshing) {
        return $.model
      }

      const condition = decisionAppliesWhen($.props.item, session.view)

      const edit = {
        version: session.view.version,
        retire,
        choice,
        instead: instead ?? '',
        why: why ?? '',
      }

      return $.evolve({
        edit: condition === undefined ? edit : { ...edit, appliesWhen: condition ?? '' },
      })
    },
    ChangedText: ($, { field, value }) => {
      const { edit } = $.model

      return edit && !$.reads.session?.pending
        ? $.evolve({ edit: { ...edit, [field]: value } })
        : $.model
    },
    CancelledEdit: ($) => ($.reads.session?.pending ? $.model : $.evolve({ edit: null })),
    SubmittedChange: submitted,
    ClickedReference: ($) => {
      const { item } = $.props

      return 'number' in item
        ? $.send(
            ThreadDecisions,
            ThreadDecisionsMessage.RequestedReference({ number: item.number }),
          )
        : $.model
    },
    ClickedOrigin: ($) => {
      const { source } = $.props.item

      return source
        ? $.send(ThreadDecisions, ThreadDecisionsMessage.RequestedSource({ id: source.thread }))
        : $.model
    },
  },
  view: (h, { expanded, edit }) => {
    const { item } = h.props
    const { session, targets } = h.reads

    if (!session?.view) {
      return h.span.attr('hidden', '')
    }

    if ('id' in item) {
      return decisionCard(h, item, session, edit)
    }

    const canAsk = session.room !== null && decisionReference(item).length <= session.room

    return h.div
      .class('decision')
      .attr('data-retired', item.retired ? '' : undefined)
      .children(
        rowHeader(h, item, session.view, expanded, canAsk),
        expanded &&
          h.div
            .class('decision-detail')
            .children(
              ...details(h, item, targets),
              actions(h, item, session, edit, canAsk),
              decisionFeedback(h, item, session, edit),
            ),
      )
  },
})

export const decisionRow = <M>(h: Html.H<M>, item: ProjectDecision) =>
  DecisionRow(h, { key: `decision-${item.number}-${item.retired}`, props: { item } })

export const decisionSuggestion = <M>(h: Html.H<M>, item: DecisionProposal) =>
  DecisionRow(h, { key: `suggestion-${item.id}`, props: { item } })
