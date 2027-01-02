import { Array as Arr } from 'effect'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import { Menu } from 'effect/ui/kit'

import { badgeClass } from '#components/Badge'
import { describedHint, namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { outbound } from './ExternalLink.ts'

type Submenu<M> = {
  readonly open: boolean
  readonly changed: (open: boolean) => M
  readonly choices: ReadonlyArray<Choice<M>>
}

export type Choice<M> = {
  readonly value: string
  readonly label: string
  readonly group?: string
  readonly icon?: IconName
  readonly message?: M | undefined
  readonly href?: string
  readonly disabled?: boolean | undefined
  readonly danger?: boolean
  readonly divided?: boolean
  readonly shortcut?: string
  readonly submenu?: Submenu<M>
}

export const choiceSections = <M>(
  sections: ReadonlyArray<ReadonlyArray<Choice<M>>>,
): ReadonlyArray<Choice<M>> =>
  sections
    .filter((section) => section.length > 0)
    .flatMap((section, index) =>
      section.map((choice, position) =>
        index > 0 && position === 0 ? { ...choice, divided: true } : choice,
      ),
    )

const menuItems = <M>(choices: ReadonlyArray<Choice<M>>) =>
  choices.map(({ value, label, disabled = false }) => ({ value, label, disabled }))

const choiceGroups = <M>(
  choices: ReadonlyArray<Choice<M>>,
): ReadonlyArray<Arr.NonEmptyReadonlyArray<Choice<M>>> =>
  Arr.isReadonlyArrayNonEmpty(choices) ? Arr.groupWith(choices, (a, b) => a.group === b.group) : []

const areaId = (key: string) => `${encodeURIComponent(key)}-area`

const choiceEvents = <M>(
  key: string,
  choices: ReadonlyArray<Choice<M>>,
  changed: (open: boolean, context: boolean) => M,
) => {
  const byValue = new Map(choices.map((choice) => [choice.value, choice.message]))

  return {
    RequestedOpen: ({ triggerId }: { readonly triggerId: string | null }) =>
      changed(true, triggerId === areaId(key)),
    RequestedClose: () => changed(false, false),
    Picked: ({ value }: { readonly value: string }) => byValue.get(value),
    Highlighted: () => undefined,
    RequestedQuery: () => undefined,
    Settled: () => undefined,
  }
}

const itemElement = <M>(h: Html.H<M>, { danger = false }: Choice<M>) =>
  h.div.class('menu-item', danger && 'menu-item-danger')

const shortcutBadge = badgeClass({ variant: 'outline', size: 'sm', glyph: true })

const itemContent = <M>(h: Html.H<M>, choice: Choice<M>) => [
  choice.icon !== undefined && icon(h, choice.icon),
  h.span.class('truncate').children(choice.label),
  choice.shortcut !== undefined &&
    h.kbd
      .class(shortcutBadge, 'menu-shortcut')
      .attr('aria-hidden', 'true')
      .children(choice.shortcut),
]

const pressedShortcut =
  <M>(choices: ReadonlyArray<Choice<M>>) =>
  ({ key, ctrl, meta, alt }: Html.KeyPayload) =>
    ctrl || meta || alt
      ? undefined
      : choices.find(({ shortcut, disabled }) => !disabled && shortcut === key.toUpperCase())
          ?.message

export type MenuOwner<M> = {
  readonly wrap: (children: View.Children<M, never>) => View.Content<M, never>
  readonly area: Html.Element<M, never, Html.Events, HTMLDivElement, 'div'>
  readonly content: (options: View.Content<M, never>) => View.Children<M, never>
}

type ChoiceMenu<M> = {
  readonly key: string
  readonly id?: string
  readonly disabled?: boolean
  readonly open: boolean
  readonly label: string
  readonly title?: string
  readonly look: string
  readonly wrapperClass?: string
  readonly menuClass?: string
  readonly side?: 'top' | 'bottom'
  readonly sideOffset?: number
  readonly content: View.Input<M>
  readonly choices: ReadonlyArray<Choice<M>>
  readonly changed: (open: boolean, context: boolean) => M
  readonly context?: boolean
  readonly owner?: MenuOwner<M>
}

export const choiceMenu = <M>(
  h: Html.H<M>,
  {
    key,
    id,
    disabled = false,
    open,
    label,
    title,
    look,
    wrapperClass = 'pull-request-menu',
    menuClass = 'thread-row-menu',
    side = 'bottom',
    sideOffset = 4,
    content,
    choices,
    changed,
    context = false,
    owner,
  }: ChoiceMenu<M>,
) => {
  const hint =
    title === undefined ? namedHint(label) : { 'aria-label': label, ...describedHint(title) }

  return Menu(h, {
    key,
    props: {
      id,
      disabled,
      open,
      items: menuItems(choices),
      ...(!context && { side, align: 'end', sideOffset }),
    },
    onEmit: choiceEvents(key, choices, changed),
    view: (menu) => {
      const item = (choice: Choice<M>) => {
        const { value, href } = choice

        const part =
          href === undefined
            ? menu.item({ element: itemElement(h, choice).key(value), value })
            : menu.linkItem({
                element: h.a
                  .class('menu-item')
                  .attrs({ ...outbound, href })
                  .key(value),
                value,
              })

        return part.children(itemContent(h, choice))
      }

      const submenuItem = (choice: Choice<M>, nested: Submenu<M>) => {
        const submenuKey = `${key}-${choice.value}`

        return Menu(h, {
          key: submenuKey,
          props: {
            parentItem: choice.value,
            open: nested.open,
            items: menuItems(nested.choices),
            sideOffset,
          },
          onEmit: choiceEvents(submenuKey, nested.choices, nested.changed),
          view: (submenu) =>
            h.div.class('menu-submenu').children(
              menu
                .item({
                  element: submenu.submenuTrigger(itemElement(h, choice)),
                  value: choice.value,
                })
                .children(
                  ...itemContent(h, choice),
                  h.span.class('menu-meta').children(icon(h, 'chevronRight')),
                ),
              submenu.mounted &&
                submenu.positioner(h.div.class('menu-positioner')).children(
                  submenu.popup(h.div.class('menu', menuClass)).children(
                    choiceGroups(nested.choices).flatMap((entries) => {
                      const items = entries.map((option) =>
                        submenu
                          .item({
                            element: itemElement(h, option).key(option.value),
                            value: option.value,
                          })
                          .children(itemContent(h, option)),
                      )

                      const { group } = entries[0]

                      return group === undefined
                        ? items
                        : submenu
                            .group({ element: h.div.key('group-' + group), group })
                            .children(
                              submenu
                                .groupLabel({ element: h.div.class('menu-group-label'), group })
                                .children(group),
                              items,
                            )
                    }),
                  ),
                ),
            ),
        })
      }

      const trigger = menu.trigger({ element: h.button.class(look).attrs(hint) }).children(content)

      const groupItems = (entries: Arr.NonEmptyReadonlyArray<Choice<M>>) => {
        const items = entries.flatMap((choice) => [
          choice.divided === true &&
            menu.separator(h.div.key(`divider-${choice.value}`).class('menu-divider')),
          choice.submenu === undefined ? item(choice) : submenuItem(choice, choice.submenu),
        ])

        const { group: label, value: group } = entries[0]

        return label === undefined
          ? items
          : menu
              .group({ element: h.div.key('group-' + group), group })
              .children(
                menu
                  .groupLabel({ element: h.div.class('menu-group-label'), group })
                  .children(label),
                items,
              )
      }

      const popup =
        menu.mounted &&
        menu
          .positioner(h.div.class('menu-positioner'))
          .children(
            menu
              .popup(h.div.class('menu', menuClass).on('keydown', pressedShortcut(choices)))
              .children(choiceGroups(choices).flatMap(groupItems)),
          )

      if (owner === undefined) {
        return h.span.class(wrapperClass).children(trigger, popup)
      }

      return owner.wrap([
        menu
          .contextTrigger(owner.area.attrs({ id: areaId(key), tabindex: '-1' }))
          .children(owner.content(h.span.class(wrapperClass).children(trigger))),
        popup,
      ])
    },
  })
}
