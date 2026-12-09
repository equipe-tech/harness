import type { ProviderName } from '@harness/contracts/provider-account'
import type { Html } from 'effect/ui/html'

import { icon, providerIcon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import type { Trigger, TriggerCharacter } from '../composer-trigger.ts'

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
  readonly searching?: boolean
}

type DrawerTable<M> = Readonly<Record<TriggerCharacter, (query: string) => DrawerContent<M>>>

type DrawerMessages<M> = {
  readonly highlighted: (row: number) => M
  readonly closed: M
}

export type Drawer<M> = DrawerContent<M> &
  DrawerMessages<M> & { readonly active: number; readonly character: TriggerCharacter }

type KeyPress = { readonly key: string; readonly shift: boolean }

export type FieldDrawer<M> = {
  readonly list: string | undefined
  readonly active: string | undefined
  readonly pressed: (press: KeyPress) => M | undefined
}

export const openDrawer = <M>(
  trigger: Trigger,
  table: DrawerTable<M>,
  messages: DrawerMessages<M>,
): Drawer<M> | undefined =>
  trigger._tag === 'Open'
    ? {
        ...table[trigger.character](trigger.query),
        ...messages,
        active: trigger.active,
        character: trigger.character,
      }
    : undefined

const rowsOf = <M>(drawer: Drawer<M>) => drawer.groups.flatMap(({ rows }) => rows)

const activeIndex = <M>(drawer: Drawer<M>) =>
  Math.max(0, Math.min(drawer.active, rowsOf(drawer).length - 1))

const steps = new Map([
  ['ArrowDown', 1],
  ['ArrowUp', -1],
])

const choices = new Set(['Enter', 'Tab'])

const chosenRow = <M>(drawer: Drawer<M>, { key, shift }: KeyPress) =>
  choices.has(key) && !shift ? rowsOf(drawer)[activeIndex(drawer)] : undefined

const pressedKey =
  <M>(drawer: Drawer<M>) =>
  (press: KeyPress): M | undefined => {
    const rows = rowsOf(drawer)
    const active = activeIndex(drawer)
    const step = steps.get(press.key)

    if (press.key === 'Escape') {
      return drawer.closed
    }

    if (step !== undefined && rows.length > 0) {
      return drawer.highlighted((active + step + rows.length) % rows.length)
    }

    const waits =
      drawer.searching === true && rows.length === 0 && choices.has(press.key) && !press.shift

    return chosenRow(drawer, press)?.picked ?? (waits ? drawer.highlighted(active) : undefined)
  }

const listId = <M>(h: Html.H<M>) => h.id('composer-drawer')

const rowId = <M>(h: Html.H<M>, index: number) => h.id('composer-drawer-row', index)

const listed = <M>(drawer: Drawer<M>) => rowsOf(drawer).length > 0

export const fieldDrawer = <M>(h: Html.H<M>, drawer: Drawer<M> | undefined) =>
  drawer && {
    list: listed(drawer) ? listId(h) : undefined,
    active: listed(drawer) ? rowId(h, activeIndex(drawer)) : undefined,
    pressed: pressedKey(drawer),
  }

const drawerRow = <M>(h: Html.H<M>, drawer: Drawer<M>, row: DrawerRow<M>, index: number) => {
  const active = index === activeIndex(drawer)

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
    .on('click', () => row.picked)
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

  if (!listed(drawer)) {
    return h.p
      .key('composer-drawer-empty')
      .class('composer-drawer composer-drawer-empty')
      .attr('role', 'status')
      .children(drawer.empty)
  }

  const offsets = groups.map((_, index) =>
    groups.slice(0, index).reduce((total, { rows }) => total + rows.length, 0),
  )

  return h.div
    .key('composer-drawer')
    .id(listId(h))
    .class('composer-drawer')
    .attrs({
      role: 'listbox',
      'aria-label': groups.map(({ label }) => label).join(', '),
      'data-trigger': drawer.character,
    })
    .children(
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
