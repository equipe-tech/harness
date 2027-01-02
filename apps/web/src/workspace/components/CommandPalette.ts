import type { PullRequestBadge } from '@harness/contracts/pull-request'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { badgeClass } from '#components/Badge'
import { dialogFrame } from '#components/DialogFrame'
import { icon } from '#components/Icon'
import { OptionWindow } from '#components/OptionWindow'
import { styleLength } from '#components/StyleLength'
import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import { highlightedEntry, paletteEntries } from '../command-palette.ts'
import type { PaletteEntry, PaletteGroup, PaletteKey } from '../command-palette.ts'
import { counted } from '../count-label.ts'
import type { MessageSearchStatus } from '../palette-messages.ts'
import { queryWords } from '../palette-ranking.ts'
import { rowAge } from '../thread-row-time.ts'
import { activityAge } from '../thread-summary.ts'
import { messageExcerpt } from './MessageExcerpt.ts'
import type { Excerpt } from './MessageExcerpt.ts'
import { rowPullRequest } from './PullRequestMark.ts'
import { highlightedTitle } from './TitleHighlight.ts'

type Badges = Readonly<Record<string, PullRequestBadge>>

type PaletteView<M> = {
  readonly query: string
  readonly active: string | null
  readonly reveal: number
  readonly groups: ReadonlyArray<PaletteGroup<M>>
  readonly now: number | null
  readonly badges: Badges
  readonly messages: MessageSearchStatus
}

type PaletteActions<M> = {
  readonly edited: (query: string) => M
  readonly stepped: (step: 1 | -1) => M
  readonly pointed: (key: string) => M
  readonly entered: (shown: { readonly query: string; readonly key: string | null }) => M
  readonly picked: (key: string) => M
  readonly escaped: M
  readonly closed: M
}

const entryHeight = 36
const headingHeight = 28
const listId = 'command-palette-list'

const PaletteSpace = styleLength('PaletteSpace', 'min-block-size')

export const FocusPalette = Mount.make('FocusPalette', {}, (input: HTMLInputElement) =>
  Effect.sync(() => {
    input.focus()

    return Component.noop
  }),
)

const optionId = (index: number) => `command-palette-option-${index}`

const keyBadge = badgeClass({ size: 'sm', glyph: true })

const keyCap = <M>(h: Html.H<M>, key: PaletteKey) =>
  h.kbd
    .key(key)
    .class(keyBadge)
    .children(key === 'Command' ? icon(h, 'command') : key === 'Control' ? 'Ctrl' : key)

const setAside = { Completed: 'Completed', Snoozed: 'Snoozed', Active: null } as const

const threadFacts = <M>(
  h: Html.H<M>,
  thread: ThreadSummary,
  now: number | null,
  badge: PullRequestBadge | undefined,
) => {
  const state = setAside[thread.lifecycle?.state ?? 'Active']
  const age = rowAge(thread, now)
  const place = thread.group ? `${thread.projectName} · ${thread.group.name}` : thread.projectName

  return [
    h.span.class('palette-place truncate').children(place),
    h.span.class('visually-hidden').children(threadStatusLabel[thread.status]),
    state !== null && h.span.class('palette-hint').children(state),
    badge && rowPullRequest(h, badge),
    age !== null && h.span.class('row-age').children(age),
  ]
}

const messageFacts = <M>(h: Html.H<M>, excerpt: Excerpt, now: number | null) => [
  messageExcerpt(h, excerpt),
  excerpt.sentAt !== null &&
    now !== null &&
    h.span.class('row-age').children(activityAge(excerpt.sentAt, now)),
]

const entryRow = <M>(
  h: Html.H<M>,
  entry: PaletteEntry<M>,
  index: number,
  count: number,
  active: boolean,
  query: string,
  now: number | null,
  badge: PullRequestBadge | undefined,
  actions: PaletteActions<M>,
) => {
  const { key, title, thread, hint, shortcut, excerpt } = entry

  return h.div
    .key(key)
    .id(optionId(index))
    .class(entry.danger ? 'menu-item menu-item-danger palette-entry' : 'menu-item palette-entry')
    .attrs({
      role: 'option',
      'aria-selected': `${active}`,
      'aria-posinset': `${index + 1}`,
      'aria-setsize': `${count}`,
      'data-highlighted': active ? '' : undefined,
      title,
    })
    .on('pointermove', () => (active ? undefined : actions.pointed(key)))
    .on('click', () => actions.picked(key))
    .children(
      thread ? threadStatus(h, thread.status) : icon(h, entry.icon ?? 'circle'),
      h.span
        .class('palette-title truncate')
        .children(excerpt ? title : highlightedTitle(h, title, queryWords(query))),
      excerpt ? messageFacts(h, excerpt, now) : thread && threadFacts(h, thread, now, badge),
      hint !== undefined && h.span.class('palette-hint').children(hint),
      shortcut && h.span.class('keys').children(shortcut.map((cap) => keyCap(h, cap))),
    )
}

const space = <M>(h: Html.H<M>, index: number, entries: number) =>
  entries > 0 &&
  h.div
    .key(`space:${index}`)
    .attrs({ 'aria-hidden': 'true', role: 'presentation' })
    .onMount(PaletteSpace({ width: entries * entryHeight }))

type PlacedGroup<M> = PaletteGroup<M> & { readonly first: number; readonly heading: number }

const placedGroups = <M>(groups: ReadonlyArray<PaletteGroup<M>>) => {
  const placed: Array<PlacedGroup<M>> = []
  let first = 0

  for (const group of groups) {
    placed.push({ ...group, first, heading: first + placed.length })

    first += group.entries.length
  }

  return placed
}

const groupEntries = <M>(
  h: Html.H<M>,
  { entries, heading }: PlacedGroup<M>,
  items: ReadonlyArray<number>,
  row: (entry: PaletteEntry<M>, offset: number) => View.Content<M>,
) => {
  const children: Array<View.Input<M>> = []
  let cursor = 0

  for (const item of items) {
    const offset = item - heading - 1
    const entry = entries[offset]

    if (entry !== undefined && offset >= cursor) {
      children.push(space(h, cursor, offset - cursor), row(entry, offset))

      cursor = offset + 1
    }
  }

  return [...children, space(h, cursor, entries.length - cursor)]
}

const paletteList = <M>(
  h: Html.H<M>,
  { query, reveal, groups, now, badges }: PaletteView<M>,
  active: number,
  count: number,
  actions: PaletteActions<M>,
) => {
  const placed = placedGroups(groups)
  const headings = placed.map(({ heading }) => heading)
  const above = headings.filter((heading, index) => heading - index <= active).length

  return OptionWindow(h, {
    key: queryWords(query).join(' '),
    props: {
      count: count + groups.length,
      active: active + above,
      reveal,
      optionSize: entryHeight,
      headings,
      headingSize: headingHeight,
    },
    onEmit: { NearEnd: () => undefined },
    view: ({ list, plan }) =>
      list(
        h.div.id(listId).class('palette-list').attrs({ role: 'listbox', 'aria-label': 'Results' }),
      ).children(
        placed.map((group) =>
          h.div
            .key(group.name)
            .attrs({ role: 'group', 'aria-labelledby': `command-palette-${group.name}` })
            .children(
              h.div
                .id(`command-palette-${group.name}`)
                .class('menu-group-label palette-heading')
                .children(group.name),
              ...groupEntries(h, group, plan.items, (entry, offset) => {
                const index = group.first + offset
                const badge = entry.thread && badges[entry.thread.id]

                return h.lazy(
                  entryRow<M>,
                  entry,
                  index,
                  count,
                  index === active,
                  query,
                  entry.thread ? now : null,
                  badge,
                  actions,
                )
              }),
            ),
        ),
      ),
  })
}

const pressedKey =
  <M>(shown: { readonly query: string; readonly key: string | null }, actions: PaletteActions<M>) =>
  ({ key, composing, alt, ctrl, meta }: Html.KeyPayload) => {
    if (composing || alt || ctrl || meta) {
      return undefined
    }

    switch (key) {
      case 'ArrowDown':
        return actions.stepped(1)
      case 'ArrowUp':
        return actions.stepped(-1)
      case 'Enter':
        return actions.entered(shown)
      case 'Escape':
        return actions.escaped
      default:
        return undefined
    }
  }

const searchNotes = {
  Settled: 'No matches.',
  Searching: 'Searching messages…',
  Failed: 'Could not search messages.',
} as const

const resultStatus = (query: string, count: number, messages: MessageSearchStatus) => {
  if (queryWords(query).length === 0) {
    return ''
  }

  return count === 0 ? searchNotes[messages] : counted(count, 'match', 'matches')
}

export const commandPalette = <M>(
  h: Html.H<M>,
  palette: PaletteView<M>,
  actions: PaletteActions<M>,
) => {
  const { query } = palette
  const entries = paletteEntries(palette.groups)
  const highlighted = highlightedEntry(entries, palette.active)
  const active = highlighted === undefined ? -1 : entries.indexOf(highlighted)

  return dialogFrame(h, {
    key: 'command-palette',
    open: true,
    closed: actions.closed,
    viewportClass: 'palette-viewport',
    popup: (dialog) =>
      dialog.popup(h.div.class('dialog palette')).children(
        dialog.title(h.h2.class('visually-hidden')).children('Command palette'),
        h.div.class('palette-search').children(
          icon(h, 'search'),
          h.input
            .class('palette-input')
            .attrs({
              role: 'combobox',
              'aria-label': 'Search threads, projects and commands',
              placeholder: 'Search threads, projects and commands',
              'aria-autocomplete': 'list',
              'aria-expanded': `${highlighted !== undefined}`,
              'aria-controls': highlighted && listId,
              'aria-activedescendant': highlighted && optionId(active),
              autocomplete: 'off',
              spellcheck: 'false',
            })
            .onMount(FocusPalette({}))
            .value(query)
            .on('input', ({ value }) => actions.edited(value))
            .on('keydown', pressedKey({ query, key: highlighted?.key ?? null }, actions), {
              preventDefault: true,
            }),
          highlighted !== undefined &&
            palette.messages !== 'Settled' &&
            h.span.class('palette-hint').children(searchNotes[palette.messages]),
        ),
        h.span
          .class('visually-hidden')
          .attr('role', 'status')
          .children(resultStatus(query, entries.length, palette.messages)),
        highlighted === undefined
          ? h.p
              .class('palette-empty')
              .attr('aria-hidden', 'true')
              .children(searchNotes[palette.messages])
          : paletteList(h, palette, active, entries.length, actions),
      ),
  })
}
