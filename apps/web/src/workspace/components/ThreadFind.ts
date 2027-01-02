import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Queue, Schema, Stream } from 'effect'
import { Component, Mount, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { inputClass } from '#components/Input'

import { matchesText, TerminalMatches } from '../terminal-search.ts'
import { streamingRow } from '../thread-find-state.ts'
import { findDocument, searchedRows, streamingDocument } from '../thread-find-text.ts'
import { trackFind } from '../thread-find-tracker.ts'
import type { FindSource } from '../thread-find-tracker.ts'
import { releaseFollow } from '../timeline-follow.ts'

const queryLimit = 200

const ThreadFindProps = Schema.Struct({
  timeline: ThreadDetail.fields.timeline,
  streaming: Schema.optionalKey(Schema.String),
  worker: Schema.Boolean,
  complete: Schema.Boolean,
  request: Schema.Natural,
})

export const ThreadFindMessage = UiSchema.TaggedEnum({
  EditedQuery: { query: Schema.String },
  SteppedMatch: { by: Schema.Literals([-1, 1]) },
  FoundMatches: { edits: Schema.Natural, steps: Schema.Int, matches: TerminalMatches },
  RequestedClose: {},
})

export const ThreadFindEvents = UiSchema.TaggedEnum({
  Closed: {},
  ChangedSearch: { searching: Schema.Boolean },
})

const ThreadFindModel = Schema.Struct({
  query: Schema.String,
  edits: Schema.Natural,
  steps: Schema.Int,
  matches: Schema.NullOr(TerminalMatches),
  announced: Schema.Struct({ navigation: Schema.String, text: Schema.String }),
})

type Props = typeof ThreadFindProps.Type

const navigationOf = (edits: number, request: number) => `${edits}:${request}`

const timelineOf = (bar: HTMLElement) =>
  bar.parentElement?.querySelector<HTMLElement>(':scope > .timeline') ?? undefined

const findSource = ({ timeline, streaming, worker }: Props): FindSource => {
  const entries = searchedRows(timeline)
  const origin = worker ? 'Worker' : 'Thread'

  return {
    rows: [
      ...entries.map(({ sequence }) => String(sequence)),
      ...(streaming ? [streamingRow] : []),
    ],
    read: (index) => {
      const entry = entries[index]

      return entry === undefined
        ? streamingDocument(streaming ?? '', origin)
        : findDocument(entry, origin)
    },
  }
}

const SearchArgs = {
  ...ThreadFindProps.fields,
  query: Schema.String,
  edits: Schema.Natural,
  steps: Schema.Int,
}

const SearchThread = Mount.makeStream(
  'SearchThread',
  { args: SearchArgs },
  (bar: HTMLElement, initial, changes) =>
    Stream.callback<typeof ThreadFindMessage.Type>((queue) =>
      Effect.gen(function* () {
        const timeline = timelineOf(bar)

        if (timeline === undefined) {
          return
        }

        const listening = new AbortController()
        const search = trackFind(timeline, listening.signal)
        let latest = initial

        yield* Effect.addFinalizer(() => Effect.sync(() => listening.abort()))

        releaseFollow(timeline)

        yield* Stream.runForEach(changes, (args) =>
          Effect.sync(() => {
            latest = args
          }),
        ).pipe(Effect.forkScoped({ startImmediately: true }))

        yield* Stream.runForEach(changes, (args) =>
          Effect.gen(function* () {
            if (!args.complete) {
              return
            }

            const { query, edits, steps, request } = args
            const navigation = navigationOf(edits, request)

            const matches = yield* search(
              { query: query.trim(), navigation, steps },
              findSource(args),
              () => navigationOf(latest.edits, latest.request) === navigation,
            )

            if (matches !== undefined) {
              const { index, total } = matches

              Queue.offerUnsafe(
                queue,
                ThreadFindMessage.FoundMatches({ edits, steps, matches: { index, count: total } }),
              )
            }
          }),
        ).pipe(Effect.forkScoped)
      }),
    ),
)

const canFocus = (element: Element | null): element is HTMLElement =>
  element !== null && element.tagName !== 'BODY' && element.isConnected && 'focus' in element

const returnFocus = (
  input: HTMLInputElement,
  previous: Element | null,
  timeline: HTMLElement | undefined,
) => {
  const { activeElement, body } = input.ownerDocument

  if (activeElement !== null && activeElement !== body && activeElement !== input) {
    return
  }

  const target = canFocus(previous) ? previous : timeline

  target?.focus({ preventScroll: true })
}

const FocusQuery = Mount.make(
  'FocusQuery',
  { args: { request: Schema.Natural } },
  (input: HTMLInputElement, _initial, changes) =>
    Effect.gen(function* () {
      const previous = input.ownerDocument.activeElement
      const timeline = input.parentElement === null ? undefined : timelineOf(input.parentElement)

      yield* Effect.addFinalizer(() => Effect.sync(() => returnFocus(input, previous, timeline)))

      yield* Stream.runForEach(changes, () =>
        Effect.sync(() => {
          input.focus()

          input.select()
        }),
      )

      return Component.noop
    }),
)

const barKey = ({
  key,
  composing,
  shift,
}: {
  readonly key: string
  readonly composing: boolean
  readonly shift: boolean
}) => {
  if (composing) {
    return undefined
  }

  if (key === 'Enter') {
    return ThreadFindMessage.SteppedMatch({ by: shift ? -1 : 1 })
  }

  return key === 'Escape' ? ThreadFindMessage.RequestedClose() : undefined
}

const iconButton = buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })

const hasQuery = (query: string) => query.trim() !== ''

const statusText = ({ query, matches }: typeof ThreadFindModel.Type) => {
  if (!hasQuery(query)) {
    return ''
  }

  return matches === null ? 'Searching…' : matchesText(matches)
}

export const ThreadFind = Html.component({
  name: 'ThreadFind',
  props: ThreadFindProps,
  model: ThreadFindModel,
  message: ThreadFindMessage,
  events: ThreadFindEvents,
}).make({
  init: () => ({
    query: '',
    edits: 0,
    steps: 0,
    matches: null,
    announced: { navigation: '', text: '' },
  }),
  update: {
    EditedQuery: ($, { query }) => {
      const searching = hasQuery(query)

      const next = $.evolve({
        query,
        edits: (edits) => edits + 1,
        steps: 0,
        matches: null,
        announced: { navigation: '', text: '' },
      })

      return searching === hasQuery($.model.query)
        ? next
        : next.emit(ThreadFindEvents.ChangedSearch({ searching }))
    },
    SteppedMatch: ($, { by }) =>
      hasQuery($.model.query) && $.model.matches?.count !== 0
        ? $.evolve({ steps: (steps) => steps + by })
        : $.model,
    FoundMatches: ($, { edits, steps, matches }) => {
      if (edits !== $.model.edits) {
        return $.model
      }

      const navigation = `${navigationOf(edits, $.props.request)}:${steps}`

      return $.evolve({
        matches,
        announced: (announced) =>
          announced.navigation === navigation
            ? announced
            : { navigation, text: matchesText(matches) },
      })
    },
    RequestedClose: ($) => $.emit(ThreadFindEvents.Closed()),
  },
  view: (h, model) => {
    const { query, edits, steps, matches, announced } = model
    const idle = matches === null || matches.count === 0

    const step = (label: string, name: 'chevronUp' | 'chevronDown', by: -1 | 1) =>
      h.button
        .class(iconButton)
        .attrs({ type: 'button', 'aria-label': label })
        .disabled(idle)
        .on('click', ThreadFindMessage.SteppedMatch({ by }))
        .children(icon(h, name))

    return h.div
      .class('thread-find')
      .attrs({
        role: 'search',
        'aria-label': 'Find in thread',
        'aria-busy': hasQuery(query) && matches === null ? 'true' : undefined,
      })
      .onMount(SearchThread({ ...h.props, query, edits, steps }))
      .children(
        h.input
          .class(inputClass({ size: 'sm' }))
          .attrs({
            type: 'text',
            'aria-label': 'Find in thread',
            placeholder: 'Find in thread',
            maxlength: String(queryLimit),
            autocomplete: 'off',
            spellcheck: 'false',
          })
          .value(query)
          .onMount(FocusQuery({ request: h.props.request }))
          .on('input', ({ value }) => ThreadFindMessage.EditedQuery({ query: value }))
          .on('keydown', barKey, { preventDefault: true }),
        h.span.class('visually-hidden').attr('aria-live', 'polite').children(announced.text),
        h.span
          .class('thread-find-count')
          .attrs({ 'aria-hidden': 'true', 'data-empty': matches?.count === 0 ? '' : undefined })
          .children(statusText(model)),
        step('Previous match', 'chevronUp', -1),
        step('Next match', 'chevronDown', 1),
        h.button
          .class(iconButton)
          .attrs({ type: 'button', 'aria-label': 'Close find' })
          .on('click', ThreadFindMessage.RequestedClose())
          .children(icon(h, 'close')),
      )
  },
})
