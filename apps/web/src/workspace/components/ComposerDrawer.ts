import type { GroupLook } from '@harness/contracts/coordination'
import type { ProviderName } from '@harness/contracts/provider-account'
import { Effect, Equal, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { icon, providerIcon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { Trigger } from '../composer-trigger.ts'
import type { OpenTrigger, TriggerCharacter } from '../composer-trigger.ts'
import type { Tone } from '../pull-request-label.ts'
import { groupMark } from './GroupMark.ts'

const visibleDrawerLines = 9

const RevealDrawerRow = Mount.make(
  'RevealDrawerRow',
  { args: { active: Schema.Int } },
  (list: HTMLElement, _args, changes) =>
    Stream.runForEach(changes, ({ active }) =>
      Effect.sync(() => {
        if (active === 0) {
          list.scrollTop = 0
        } else {
          list.querySelector('[data-highlighted]')?.scrollIntoView({ block: 'nearest' })
        }
      }),
    ).pipe(Effect.as(Component.noop)),
)

type DrawerIcon =
  | IconName
  | { readonly provider: ProviderName }
  | { readonly look: GroupLook | null }

export type DrawerRow<M> = {
  readonly key: string
  readonly icon?: DrawerIcon
  readonly tone?: Tone
  readonly label: string
  readonly description: string
  readonly aside?: string
  readonly title?: string
  readonly picked: M
}

type DrawerGroup<M> = {
  readonly label: string
  readonly rows: ReadonlyArray<DrawerRow<M>>
}

export type DrawerContent<M> = {
  readonly groups: ReadonlyArray<DrawerGroup<M>>
  readonly empty: string
  readonly status?: string
  readonly searching?: boolean
  readonly unchosen?: 'Wait' | 'Send'
}

type DrawerTable<M> = Readonly<Record<TriggerCharacter, (query: string) => DrawerContent<M>>>

type DrawerMessages<M> = {
  readonly clicked: (choice: M) => M
  readonly highlighted: (row: string | null) => M
  readonly closed: M
}

export type Drawer<M> = DrawerContent<M> &
  Omit<DrawerMessages<M>, 'highlighted'> & {
    readonly highlighted: (index: number) => M
    readonly rows: ReadonlyArray<DrawerRow<M>>
    readonly active: number
    readonly waits: boolean
    readonly trigger: OpenTrigger
  }

export const ShownRow = Schema.Struct({
  trigger: Trigger.cases.Open,
  row: Schema.NullOr(Schema.String),
})

type KeyPress = { readonly key: string; readonly shift: boolean }

export type FieldDrawer<M> = {
  readonly list: string | undefined
  readonly active: string | undefined
  readonly pressed: (press: KeyPress) => M | undefined
}

export const openDrawer = <M>(
  trigger: Trigger,
  table: DrawerTable<M>,
  actions: (trigger: OpenTrigger) => DrawerMessages<M>,
): Drawer<M> | undefined => {
  if (trigger._tag !== 'Open') {
    return undefined
  }

  const { character, active, query } = trigger
  const messages = actions(trigger)
  const content = table[character](query)
  const rows = content.groups.flatMap((group) => group.rows)
  const { unchosen } = content
  const implicit = unchosen === undefined ? 0 : -1

  return {
    ...content,
    trigger,
    rows,
    active: active === null ? implicit : rows.findIndex(({ key }) => key === active),
    waits:
      active !== null || (unchosen !== 'Send' && (rows.length > 0 || content.searching === true)),
    ...messages,
    highlighted: (index) => messages.highlighted(rows[index]?.key ?? null),
  }
}

export const hasDrawerChoice = <M>(
  drawer: Drawer<M> | undefined,
  choice: M & { readonly clicked?: true },
) => {
  if (drawer === undefined) {
    return false
  }

  return choice.clicked
    ? drawer.rows.some(({ picked }) => Equal.equals(drawer.clicked(picked), choice))
    : Equal.equals(drawer.rows[drawer.active]?.picked, choice)
}

export const shownRow = <M>(drawer: Drawer<M> | undefined): typeof ShownRow.Type | null =>
  drawer === undefined
    ? null
    : { trigger: drawer.trigger, row: drawer.rows[drawer.active]?.key ?? null }

export const typedAhead = (
  shown: typeof ShownRow.Type | null,
  { character, start, query }: OpenTrigger,
) =>
  shown?.trigger.character !== character ||
  shown.trigger.start !== start ||
  shown.trigger.query !== query

const changedRow = <M>(
  { trigger }: Drawer<M>,
  shown: typeof ShownRow.Type | null,
  row: DrawerRow<M> | undefined,
) => Equal.equals(shown?.trigger, trigger) && shown?.row !== row?.key

export const enteredRow = <M>(
  drawer: Drawer<M>,
  shown: typeof ShownRow.Type | null,
): M | 'Wait' | undefined => {
  const row = drawer.rows[drawer.active]
  const replaced = changedRow(drawer, shown, row)

  if (row !== undefined && !replaced) {
    return row.picked
  }

  return drawer.waits || (replaced && shown?.row !== null) ? 'Wait' : undefined
}

const steps = new Map([
  ['ArrowDown', 1],
  ['ArrowUp', -1],
])

const pressedKey =
  <M>(drawer: Drawer<M>) =>
  (press: KeyPress): M | undefined => {
    const { rows, active } = drawer
    const step = steps.get(press.key)

    if (press.key === 'Escape') {
      return drawer.closed
    }

    if (step !== undefined && rows.length > 0) {
      const from = step < 0 ? Math.max(0, active) : active

      return drawer.highlighted((from + step + rows.length) % rows.length)
    }

    if (press.shift || press.key !== 'Tab') {
      return undefined
    }

    return rows[active]?.picked ?? (drawer.waits ? drawer.highlighted(active) : undefined)
  }

const listId = <M>(h: Html.H<M>) => h.id('composer-drawer')

const rowId = <M>(h: Html.H<M>, index: number) => h.id('composer-drawer-row', index)

export const fieldDrawer = <M>(h: Html.H<M>, drawer: Drawer<M> | undefined) =>
  drawer && {
    list: drawer.rows.length > 0 ? listId(h) : undefined,
    active: drawer.rows[drawer.active] && rowId(h, drawer.active),
    pressed: pressedKey(drawer),
  }

const drawerIcon = <M>(h: Html.H<M>, shown: DrawerIcon) => {
  if (typeof shown === 'string') {
    return icon(h, shown)
  }

  return 'look' in shown ? groupMark(h, shown.look) : providerIcon(h, shown.provider)
}

const drawerRow = <M>(h: Html.H<M>, drawer: Drawer<M>, row: DrawerRow<M>, index: number) => {
  const active = index === drawer.active

  return h.div
    .key(row.key)
    .id(rowId(h, index))
    .class('menu-item composer-drawer-row')
    .attrs({
      role: 'option',
      'aria-selected': `${active}`,
      'data-highlighted': active ? '' : undefined,
      'data-tone': row.tone,
      title: row.title,
    })
    .on('mousedown', () => drawer.highlighted(index), { preventDefault: true })
    .on('pointermove', () => (active ? undefined : drawer.highlighted(index)))
    .on('click', () => drawer.clicked(row.picked))
    .children(
      row.icon && drawerIcon(h, row.icon),
      h.span.class('composer-drawer-name').children(row.label),
      h.span.class('truncate muted').children(row.description),
      row.aside !== undefined && h.span.class('composer-drawer-aside').children(row.aside),
    )
}

export const composerDrawer = <M>(h: Html.H<M>, drawer: Drawer<M>) => {
  const groups = drawer.groups.filter(({ rows }) => rows.length > 0)

  if (drawer.rows.length === 0) {
    return h.p
      .key('composer-drawer-empty')
      .class('composer-drawer composer-drawer-empty')
      .attr('role', 'status')
      .children(drawer.empty)
  }

  const offsets = groups.map((_, index) =>
    groups.slice(0, index).reduce((total, { rows }) => total + rows.length, 0),
  )

  const list = h.div
    .key('composer-drawer')
    .id(listId(h))
    .class('composer-drawer')
    .attrs({
      role: 'listbox',
      'aria-label': groups.map(({ label }) => label).join(', '),
    })

  const scrolls =
    (drawer.trigger.character === '@' || drawer.trigger.character === '#') &&
    drawer.rows.length + groups.length >= visibleDrawerLines

  return (scrolls ? list.onMount(RevealDrawerRow({ active: drawer.active })) : list).children(
    drawer.status &&
      h.div
        .key('status')
        .class('composer-drawer-empty')
        .attr('role', 'status')
        .children(drawer.status),
    ...groups.map((group, index) =>
      h.div
        .key(group.label)
        .attrs({ role: 'group', 'aria-labelledby': h.id('composer-drawer-group', index) })
        .children(
          h.div
            .id(h.id('composer-drawer-group', index))
            .class('menu-group-label')
            .children(group.label),
          ...group.rows.map((row, at) => drawerRow(h, drawer, row, (offsets[index] ?? 0) + at)),
        ),
    ),
  )
}
