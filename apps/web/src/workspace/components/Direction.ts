import { ProjectDecisions } from '@harness/contracts/project-decisions'
import type { ProjectDecision } from '@harness/contracts/project-decisions'
import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import type { ConversationEntry } from '../conversation-pages.ts'
import { decisionIndex } from '../decision-index.ts'
import { overviewHeading } from './ActivityRow.ts'
import { decisionRow } from './DecisionRow.ts'
import { DecisionUsageSummary } from './DecisionUsage.ts'
import { threadTargets } from './ThreadLink.ts'
import type { ThreadLinks } from './ThreadLink.ts'

export const inlineDecisions = <M>(
  h: Html.H<M>,
  rows: ReadonlyArray<ProjectDecision> | undefined,
  entry: ConversationEntry,
) =>
  rows &&
  (entry._tag === 'Message' || entry._tag === 'Answer' || entry._tag === 'RunContinued') &&
  h.div
    .key(`decisions-${entry.sequence}`)
    .class('decision-callouts')
    .children(rows.map((item) => decisionRow(h, item)))

const DirectionMessage = UiSchema.TaggedEnum({
  ToggledRetired: {},
  ShowedMore: { retired: Schema.Boolean },
})

const pageSize = 12

const Direction = Html.component({
  name: 'Direction',
  props: ProjectDecisions,
  model: Schema.Struct({
    retired: Schema.Boolean,
    standingCount: Schema.Natural,
    retiredCount: Schema.Natural,
  }),
  message: DirectionMessage,
  restore: false,
}).make({
  init: () => ({ retired: false, standingCount: pageSize, retiredCount: pageSize }),
  update: {
    ToggledRetired: ($) => $.evolve({ retired: !$.model.retired }),
    ShowedMore: ($, { retired }) =>
      retired
        ? $.evolve({ retiredCount: (count) => count + pageSize })
        : $.evolve({ standingCount: (count) => count + pageSize }),
  },
  view: (h, { retired, standingCount, retiredCount }) => {
    const { standing, retired: previous } = decisionIndex(h.props)

    const more = (past: boolean) =>
      h.button
        .class('worker-more')
        .attr('type', 'button')
        .on('click', DirectionMessage.ShowedMore({ retired: past }))
        .children(past ? 'Show more retired decisions' : 'Show more decisions')

    return h.section
      .class('direction')
      .attr('aria-label', 'Project decisions')
      .children(
        overviewHeading(h, 'Decisions', standing.length),
        standing.length === 0 &&
          h.p.class('direction-empty').children('Approved decisions appear here.'),
        ...standing.slice(0, standingCount).map((item) => decisionRow(h, item)),
        standing.length > standingCount && more(false),
        previous.length > 0 &&
          h.button
            .class('worker-more')
            .attrs({ type: 'button', 'aria-expanded': retired ? 'true' : 'false' })
            .on('click', DirectionMessage.ToggledRetired())
            .children(icon(h, 'chevronRight'), `${previous.length} retired`),
        retired && previous.slice(0, retiredCount).map((item) => decisionRow(h, item)),
        retired && previous.length > retiredCount && more(true),
        DecisionUsageSummary(h, { props: { thread: h.props.thread, live: true } }),
      )
  },
})

export const direction = <M>(h: Html.H<M>, view: ProjectDecisions, links: ThreadLinks<M>) =>
  threadTargets(
    h,
    links.from,
    links,
    Direction(h, { key: JSON.stringify([view.project, view.thread]), props: view }),
  )
