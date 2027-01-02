import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Queue, Schema, Stream } from 'effect'
import { Command, Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { WorkDisplay } from '../../settings/preferences.ts'
import { trackCitationJumps } from '../citation-jump.ts'
import { citationPlace } from '../citation-place.ts'
import { CitationVisit, visitIn } from '../citation-visit.ts'
import { RunFolds, RunFoldsMessage } from './RunFold.ts'

const CitationRevealProps = Schema.Struct({
  visit: Schema.NullOr(CitationVisit),
  place: Schema.Literals(['Loading', 'Missing', 'Folded', 'Shown']),
  fold: Schema.NullOr(Schema.Natural),
  display: WorkDisplay,
})

const notices = {
  Changed: 'The quoted text has changed. The saved quote is unchanged.',
  Missing: 'The cited response is unavailable. The quote is still saved in your citation.',
}

const Notice = Schema.Literals(['Changed', 'Missing'])

const CitationRevealMessage = UiSchema.TaggedEnum({
  ReachedCitation: { visit: Schema.Natural, notice: Schema.NullOr(Notice) },
  FoundFold: { fold: Schema.Natural },
  ElapsedNotice: {},
})

const WaitForNotice = Command.make('workspace/WaitForCitationNotice', {}, () =>
  Effect.as(Effect.sleep('6 seconds'), CitationRevealMessage.ElapsedNotice()),
)

const { visit, place, fold } = CitationRevealProps.fields

const RevealCitation = Mount.makeStream(
  'RevealCitation',
  { args: { visit, place, fold } },
  (node: HTMLElement, _initial, changes) =>
    Stream.callback<typeof CitationRevealMessage.Type>((queue) => {
      const reached = (count: number, notice: typeof Notice.Type | null) =>
        Queue.offerUnsafe(queue, CitationRevealMessage.ReachedCitation({ visit: count, notice }))

      return Effect.gen(function* () {
        const timeline = 'closest' in node ? node.closest<HTMLElement>('.timeline') : null

        if (timeline === null) {
          return
        }

        const listening = new AbortController()
        const jump = trackCitationJumps(timeline, listening.signal)
        let handled = 0
        let unfolded = 0

        yield* Effect.addFinalizer(() => Effect.sync(() => listening.abort()))

        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            const count = next.visit?.visit ?? 0

            if (next.visit === null || count === handled || next.place === 'Loading') {
              return
            }

            if (next.place === 'Folded' && next.fold !== null) {
              if (unfolded !== count) {
                unfolded = count

                Queue.offerUnsafe(queue, CitationRevealMessage.FoundFold({ fold: next.fold }))
              }

              return
            }

            handled = count

            if (next.place === 'Missing') {
              reached(count, 'Missing')
            } else {
              jump(next.visit.citation, (found) => reached(count, found ? null : 'Changed'))
            }
          }),
        ).pipe(Effect.forkScoped)
      })
    }),
)

const CitationReveal = Html.component({
  name: 'CitationReveal',
  props: CitationRevealProps,
  model: Schema.Struct({ notice: Schema.NullOr(Notice) }),
  reads: { choices: { provider: RunFolds } },
  message: CitationRevealMessage,
  events: UiSchema.TaggedEnum({ Settled: { visit: Schema.Natural } }),
}).make({
  init: () => ({ notice: null }),
  update: {
    ReachedCitation: ($, { visit: count, notice }) => {
      const settled = $.evolve({ notice }).emit({ _tag: 'Settled', visit: count })

      return notice === null ? settled : settled.run(WaitForNotice.make())
    },
    FoundFold: ($, { fold: sequence }) =>
      $.send(
        RunFolds,
        RunFoldsMessage.ToggledRunFold({
          sequence,
          choice: { display: $.props.display, expanded: true },
        }),
      ),
    ElapsedNotice: ($) => $.evolve({ notice: null }),
  },
  view: (h, { notice }) =>
    h.div
      .class('citation-reveal')
      .attr('role', 'status')
      .onMount(RevealCitation({ visit: h.props.visit, place: h.props.place, fold: h.props.fold }))
      .children(notice !== null && h.p.class('citation-notice').children(notices[notice])),
})

export type FollowedVisit<M> = {
  readonly visit: CitationVisit | null
  readonly settled: (settled: { readonly visit: number }) => M
}

export const citationReveal = <M>(
  h: Html.H<M>,
  thread: ThreadDetail,
  pages: Parameters<typeof citationPlace>[1],
  display: WorkDisplay,
  { visit: followed, settled }: FollowedVisit<M>,
) => {
  const shown = visitIn(thread.id, followed)

  return CitationReveal(h, {
    key: `citation-${thread.id}`,
    props: { visit: shown, ...citationPlace(thread, pages, shown), display },
    onEmit: { Settled: ({ visit: count }) => settled({ visit: count }) },
  })
}
