import type { ProviderName } from '@harness/contracts/provider-account'
import { Effect, Equal, Schema, Stream } from 'effect'
import { Component, Mount } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { icon, providerIcon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import type { OpenTrigger, Trigger, TriggerCharacter } from '../composer-trigger.ts'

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

export type DrawerRow<M> = {
  readonly key: string
  readonly icon?: IconName | { readonly provider: ProviderName }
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
}

type DrawerTable<M> = Readonly<Record<TriggerCharacter, (query: string) => DrawerContent<M>>>

type DrawerMessages<M> = {
  readonly clicked: (choice: M) => M
  readonly highlighted: (row: number) => M
  readonly closed: M
}

export type Drawer<M> = DrawerContent<M> &
  DrawerMessages<M> & {
    readonly rows: ReadonlyArray<DrawerRow<M>>
    readonly active: number
    readonly character: TriggerCharacter
  }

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
  const index = active < 0 ? rows.length + active : active
  const filesPending = character === '@' && content.searching === true

  return {
    ...content,
    character,
    rows,
    active: Math.max(0, Math.min(index, rows.length - 1)),
    ...messages,
    highlighted: filesPending
      ? (row) => messages.highlighted(row - rows.length)
      : messages.highlighted,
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

const steps = new Map([
  ['ArrowDown', 1],
  ['ArrowUp', -1],
])

const choices = new Set(['Enter', 'Tab'])

const pressedKey =
  <M>(drawer: Drawer<M>) =>
  (press: KeyPress): M | undefined => {
    const { rows, active } = drawer
    const step = steps.get(press.key)

    if (press.key === 'Escape') {
      return drawer.closed
    }

    if (step !== undefined && rows.length > 0) {
      return drawer.highlighted((active + step + rows.length) % rows.length)
    }

    if (press.shift || !choices.has(press.key)) {
      return undefined
    }

    return rows[active]?.picked ?? (drawer.searching ? drawer.highlighted(active) : undefined)
  }

const listId = <M>(h: Html.H<M>) => h.id('composer-drawer')

const rowId = <M>(h: Html.H<M>, index: number) => h.id('composer-drawer-row', index)

export const fieldDrawer = <M>(h: Html.H<M>, drawer: Drawer<M> | undefined) =>
  drawer && {
    list: drawer.rows.length > 0 ? listId(h) : undefined,
    active: drawer.rows.length > 0 ? rowId(h, drawer.active) : undefined,
    pressed: pressedKey(drawer),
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
      title: row.title,
    })
    .on('mousedown', () => drawer.highlighted(index), { preventDefault: true })
    .on('pointermove', () => (active ? undefined : drawer.highlighted(index)))
    .on('click', () => drawer.clicked(row.picked))
    .children(
      typeof row.icon === 'string'
        ? icon(h, row.icon)
        : row.icon && providerIcon(h, row.icon.provider),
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
      'data-trigger': drawer.character,
    })

  const scrolls =
    drawer.character === '@' && drawer.rows.length + groups.length >= visibleDrawerLines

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
