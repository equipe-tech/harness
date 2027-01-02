import { Effect, Function, Queue, Schema, Stream } from 'effect'
import { Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { WorkDisplay } from '../../settings/preferences.ts'
import type { conversationPages } from '../conversation-pages.ts'
import { RunFoldChoice, RunFoldChoices, RunFoldLimit } from '../run-folds.ts'
import type { RunFold } from '../run-folds.ts'
import { isNearTimelineEnd } from '../timeline-scroll.ts'

const RunFoldsMessage = UiSchema.TaggedEnum({
  ToggledRunFold: { sequence: Schema.Natural, choice: RunFoldChoice },
  ChangedFoldLimit: { limit: Schema.NullOr(RunFoldLimit) },
})

export const RunFolds = Html.component({
  name: 'RunFolds',
  model: Schema.Struct({ choices: RunFoldChoices, limit: Schema.NullOr(RunFoldLimit) }),
  message: RunFoldsMessage,
  shares: {
    schema: RunFoldChoices,
    value: ({ model }) => model.choices,
    receives: ['ToggledRunFold', 'ChangedFoldLimit'],
  },
}).make({
  init: () => ({ choices: {}, limit: null }),
  update: {
    ToggledRunFold: ($, { sequence, choice }) =>
      $.evolve({ choices: (choices) => ({ ...choices, [sequence]: choice }) }),
    ChangedFoldLimit: ($, { limit }) => $.evolve({ limit }),
  },
  parts: (_parts, model) => ({ folds: model }),
})

const isPaused = (timeline: HTMLElement) =>
  !timeline.hasAttribute('data-following') &&
  (timeline.hasAttribute('data-paused') || !isNearTimelineEnd(timeline))

const WatchReading = Mount.makeStream('WatchReading', {}, (node: HTMLElement) =>
  Stream.callback<boolean>((queue) =>
    Effect.gen(function* () {
      if (typeof MutationObserver === 'undefined') {
        return
      }

      const timeline = node.closest<HTMLElement>('.timeline')

      if (timeline === null) {
        return
      }

      const report = () => Queue.offerUnsafe(queue, isPaused(timeline))
      const follows = new MutationObserver(report)

      follows.observe(timeline, { attributeFilter: ['data-following', 'data-paused'] })

      timeline.addEventListener('scroll', report, { passive: true })

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          follows.disconnect()

          timeline.removeEventListener('scroll', report)
        }),
      )
    }),
  ).pipe(Stream.changes),
)

const RunFoldPauseMessage = UiSchema.TaggedEnum({ ChangedReading: { paused: Schema.Boolean } })

export const RunFoldPause = Html.component({
  name: 'RunFoldPause',
  props: Schema.Struct({ through: Schema.Natural }),
  model: Schema.Struct({}),
  reads: { choices: { provider: RunFolds } },
  message: RunFoldPauseMessage,
}).make({
  init: () => ({}),
  update: {
    ChangedReading: ($, { paused }) =>
      $.send(
        RunFolds,
        RunFoldsMessage.ChangedFoldLimit({ limit: paused ? { through: $.props.through } : null }),
      ),
  },
  view: (h) =>
    h.span
      .attr('hidden', '')
      .onMount(
        WatchReading().pipe(Mount.map((paused) => RunFoldPauseMessage.ChangedReading({ paused }))),
      ),
})

const RunFoldRowProps = Schema.Struct({
  sequence: Schema.Natural,
  expanded: Schema.Boolean,
  title: Schema.String,
  detail: Schema.UndefinedOr(Schema.String),
  display: WorkDisplay,
  reply: Schema.optionalKey(Schema.Literal(true)),
})

const RunFoldRowMessage = UiSchema.TaggedEnum({ ClickedRunFold: {} })

const RunFoldRow = Html.component({
  name: 'RunFoldRow',
  props: RunFoldRowProps,
  model: Schema.Struct({}),
  reads: { choices: { provider: RunFolds } },
  message: RunFoldRowMessage,
}).make({
  init: () => ({}),
  update: {
    ClickedRunFold: ($) => {
      const { sequence, display, expanded } = $.props

      return $.send(
        RunFolds,
        RunFoldsMessage.ToggledRunFold({ sequence, choice: { display, expanded: !expanded } }),
      )
    },
  },
  view: (h) => {
    const { sequence, expanded, title, detail, reply } = h.props

    return h.button
      .key(`fold-${sequence}`)
      .class('run-fold', reply && 'run-fold-reply')
      .attrs({ type: 'button', 'aria-expanded': `${expanded}`, 'data-fold': String(sequence) })
      .on('click', RunFoldRowMessage.ClickedRunFold())
      .children(
        h.span
          .class('work-disclosure')
          .children(icon(h, expanded ? 'chevronDown' : 'chevronRight')),
        h.span.class('run-fold-label').children(
          h.span
            .class('run-fold-title')
            .attr('title', reply && title)
            .children(title),
          detail !== undefined && h.span.class('run-fold-detail').children(`· ${detail}`),
        ),
      )
  },
})

export const runFoldRow = <M>(
  h: Html.H<M>,
  { sequence, expanded, title, detail, replacedBy }: RunFold,
  display: WorkDisplay,
) =>
  RunFoldRow(h, {
    key: `fold-${sequence}`,
    props: {
      sequence,
      expanded,
      title,
      detail,
      display,
      ...(replacedBy !== undefined && { reply: true }),
    },
  })

export const RunFoldStates = Schema.Array(
  Schema.Struct({
    sequence: Schema.Natural,
    through: Schema.Natural,
    expanded: Schema.Boolean,
  }),
)

export const revealEntryEvent = 'harness:reveal-entry'

const WatchRevealedEntries = Mount.makeStream('WatchRevealedEntries', {}, (node: HTMLElement) =>
  Stream.callback<number>((queue) =>
    Effect.gen(function* () {
      if (typeof MutationObserver === 'undefined') {
        return
      }

      const timeline = node.closest<HTMLElement>('.timeline')
      const listening = new AbortController()

      timeline?.addEventListener(
        revealEntryEvent,
        (event) => {
          if ('detail' in event && typeof event.detail === 'number') {
            Queue.offerUnsafe(queue, event.detail)
          }
        },
        { signal: listening.signal },
      )

      yield* Effect.addFinalizer(() => Effect.sync(() => listening.abort()))
    }),
  ),
)

const RunFoldOpeningMessage = UiSchema.TaggedEnum({ RevealedEntry: { entry: Schema.Number } })

export const RunFoldOpening = Html.component({
  name: 'RunFoldOpening',
  props: Schema.Struct({ folds: Schema.optionalKey(RunFoldStates), display: WorkDisplay }),
  model: Schema.Struct({}),
  reads: { choices: { provider: RunFolds } },
  message: RunFoldOpeningMessage,
}).make({
  init: () => ({}),
  update: {
    RevealedEntry: ($, { entry }) => {
      const { folds = [], display } = $.props

      const fold = folds.find(
        ({ sequence, through, expanded }) => !expanded && sequence <= entry && entry <= through,
      )

      return fold === undefined
        ? $.model
        : $.send(
            RunFolds,
            RunFoldsMessage.ToggledRunFold({
              sequence: fold.sequence,
              choice: { display, expanded: true },
            }),
          )
    },
  },
  view: (h) =>
    h.span
      .attr('hidden', '')
      .onMount(
        WatchRevealedEntries().pipe(
          Mount.map((entry) => RunFoldOpeningMessage.RevealedEntry({ entry })),
        ),
      ),
})

type Pages = ReturnType<typeof conversationPages>

const foldsOf = Function.memoize(({ items }: Pages['history']) =>
  items.flatMap(({ rows }) =>
    rows.flatMap((row) =>
      row._tag === 'RunFold'
        ? [
            {
              sequence: row.sequence,
              through: row.through,
              expanded: row.expanded,
            },
          ]
        : [],
    ),
  ),
)

const furthestFold = Function.memoize(({ items }: Pages['history']) =>
  items
    .flatMap(({ rows }) => rows)
    .reduce(
      (furthest, row) =>
        row._tag === 'RunFold' ? Math.max(furthest, row.replacedBy ?? row.through) : furthest,
      0,
    ),
)

export const foldedThrough = ({ history, latest }: Pages) =>
  Math.max(furthestFold(history), furthestFold(latest))

export const shownFolds = ({ history, latest }: Pages) => {
  const folds = [...foldsOf(history), ...foldsOf(latest)]

  return folds.length > 0 ? { folds } : {}
}
