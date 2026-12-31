import { DecisionScope, ProjectDecisions } from '@harness/contracts/project-decisions'
import { Effect, Schema } from 'effect'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html, HtmlFiles } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { decisionExportFile } from '../decision-export.ts'
import { decisionIndex } from '../decision-index.ts'
import { requireServerSupport, WorkspaceClient } from '../services/WorkspaceClient.ts'
import { overviewHeading } from './ActivityRow.ts'
import type { DecisionSession } from './DecisionEditor.ts'
import { decisionRow } from './DecisionRow.ts'
import { DecisionUsageSummary } from './DecisionUsage.ts'
import { ThreadDecisions } from './ThreadDecisions.ts'
import { threadTargets } from './ThreadLink.ts'
import type { ThreadLinks } from './ThreadLink.ts'

export const inlineDecisions = <M>(
  h: Html.H<M>,
  view: ProjectDecisions | null,
  sequence: number,
) => {
  const rows = view && decisionIndex(view).inline.get(sequence)

  return (
    rows &&
    h.div
      .key(`decisions-${sequence}`)
      .class('decision-callouts')
      .children(rows.map((item) => decisionRow(h, item)))
  )
}

const ExportTarget = Schema.Struct({
  ...DecisionScope.fields,
  version: ProjectDecisions.fields.version,
})

type ExportTarget = typeof ExportTarget.Type

const { decisions: ExportDecisions } = ProjectDecisions.fields

const DirectionMessage = UiSchema.TaggedEnum({
  ToggledRetired: {},
  ShowedMore: { retired: Schema.Boolean },
  ClickedExport: { target: ExportTarget },
  CheckedExport: { target: ExportTarget, decisions: Schema.NullOr(ExportDecisions) },
})

const matchesExport = ({ project, thread, version }: ExportTarget, view: ProjectDecisions) =>
  view.project === project &&
  view.thread === thread &&
  view.version === version &&
  view.observer.enabled &&
  view.permitted

const exportReady = (target: ExportTarget, session: DecisionSession | undefined) =>
  session?.live &&
  !session.refreshing &&
  !session.pending &&
  session.view &&
  matchesExport(target, session.view)

class CheckDecisionExport extends Command.Service<CheckDecisionExport>()(
  'workspace/CheckDecisionExport',
  {
    args: { target: ExportTarget },
    success: Schema.NullOr(ExportDecisions),
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) =>
        ({ target }) =>
          requireServerSupport(
            client.GetProjectDecisions({ project: target.project, thread: target.thread }),
          ).pipe(
            Effect.map((view) =>
              matchesExport(target, view) ? decisionIndex(view).standing : null,
            ),
            Effect.orElseSucceed(() => null),
          ),
    ),
  )
}

const DownloadDecisions = Command.make(
  'workspace/DownloadDecisions',
  { args: { decisions: ExportDecisions } },
  ({ decisions }) =>
    HtmlFiles.download(decisionExportFile(decisions)).pipe(Effect.as(Component.noop)),
)

const directionHeading = (
  h: Html.H<typeof DirectionMessage.Type>,
  view: ProjectDecisions,
  session: DecisionSession | undefined,
  count: number,
  exporting: boolean,
) => {
  const { project, thread, version } = view
  const target = { project, thread, version }

  return h.div.class('direction-heading').children(
    overviewHeading(h, 'Decisions', count),
    h.button
      .class(buttonClass({ variant: 'ghost', size: 'xs' }))
      .attrs({ type: 'button', 'aria-busy': exporting ? 'true' : undefined })
      .disabled(exporting || count === 0 || !exportReady(target, session))
      .on('click', DirectionMessage.ClickedExport({ target }))
      .children(icon(h, 'download'), 'Export Markdown'),
  )
}

const pageSize = 12

const Direction = Html.component({
  name: 'Direction',
  props: ProjectDecisions,
  model: Schema.Struct({
    retired: Schema.Boolean,
    standingCount: Schema.Natural,
    retiredCount: Schema.Natural,
    exporting: Schema.Boolean,
    exportFailed: Schema.Boolean,
  }),
  message: DirectionMessage,
  restore: false,
  reads: { session: { provider: ThreadDecisions, optional: true } },
})
  .make({
    init: () => ({
      retired: false,
      standingCount: pageSize,
      retiredCount: pageSize,
      exporting: false,
      exportFailed: false,
    }),
    update: {
      ToggledRetired: ($) => $.evolve({ retired: !$.model.retired }),
      ShowedMore: ($, { retired }) =>
        retired
          ? $.evolve({ retiredCount: (count) => count + pageSize })
          : $.evolve({ standingCount: (count) => count + pageSize }),
      ClickedExport: ($, { target }) =>
        !$.model.exporting && exportReady(target, $.reads.session)
          ? $.evolve({ exporting: true, exportFailed: false }).run(
              CheckDecisionExport.make({ target }).pipe(
                Command.map((decisions) => DirectionMessage.CheckedExport({ target, decisions })),
              ),
            )
          : $.model,
      CheckedExport: ($, { target, decisions }) =>
        decisions && matchesExport(target, $.props) && exportReady(target, $.reads.session)
          ? $.evolve({ exporting: false }).run(DownloadDecisions.make({ decisions }))
          : $.evolve({ exporting: false, exportFailed: true }),
    },
    view: (h, { retired, standingCount, retiredCount, exporting, exportFailed }) => {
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
          directionHeading(h, h.props, h.reads.session, standing.length, exporting),
          exportFailed &&
            h.p
              .class('direction-empty')
              .attr('role', 'alert')
              .children('Could not verify current decisions. Try exporting again.'),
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
  .pipe(Component.provide(CheckDecisionExport.layer))

export const direction = <M>(h: Html.H<M>, view: ProjectDecisions, links: ThreadLinks<M>) =>
  threadTargets(
    h,
    links.from,
    links,
    Direction(h, { key: JSON.stringify([view.project, view.thread]), props: view }),
  )
