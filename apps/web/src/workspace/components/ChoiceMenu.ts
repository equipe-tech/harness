import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import { Menu } from 'effect/ui/kit'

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
  readonly icon?: IconName
  readonly message?: M | undefined
  readonly href?: string
  readonly disabled?: boolean | undefined
  readonly danger?: boolean
  readonly divided?: boolean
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

const choiceEvents = <M>(choices: ReadonlyArray<Choice<M>>, changed: (open: boolean) => M) => {
  const byValue = new Map(choices.map((choice) => [choice.value, choice.message]))

  return {
    RequestedOpen: () => changed(true),
    RequestedClose: () => changed(false),
    Picked: ({ value }: { readonly value: string }) => byValue.get(value),
    Highlighted: () => undefined,
    RequestedQuery: () => undefined,
    Settled: () => undefined,
  }
}

const itemElement = <M>(h: Html.H<M>, { danger = false }: Choice<M>) =>
  h.div.class('menu-item', danger && 'menu-item-danger')

const itemContent = <M>(h: Html.H<M>, choice: Choice<M>) => [
  choice.icon !== undefined && icon(h, choice.icon),
  h.span.class('truncate').children(choice.label),
]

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
  readonly changed: (open: boolean) => M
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
  }: ChoiceMenu<M>,
) => {
  const hint =
    title === undefined ? namedHint(label) : { 'aria-label': label, ...describedHint(title) }

  return Menu(h, {
    key,
    props: { id, disabled, open, items: menuItems(choices), side, align: 'end', sideOffset },
    onEmit: choiceEvents(choices, changed),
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

      const submenuItem = (choice: Choice<M>, nested: Submenu<M>) =>
        Menu(h, {
          key: `${key}-${choice.value}`,
          props: {
            parentItem: choice.value,
            open: nested.open,
            items: menuItems(nested.choices),
            sideOffset,
          },
          onEmit: choiceEvents(nested.choices, nested.changed),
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
                    nested.choices.map((option) =>
                      submenu
                        .item({
                          element: itemElement(h, option).key(option.value),
                          value: option.value,
                        })
                        .children(itemContent(h, option)),
                    ),
                  ),
                ),
            ),
        })

      return h.span
        .class(wrapperClass)
        .children(
          menu.trigger({ element: h.button.class(look).attrs(hint) }).children(content),
          menu.mounted &&
            menu
              .positioner(h.div.class('menu-positioner'))
              .children(
                menu
                  .popup(h.div.class('menu', menuClass))
                  .children(
                    choices.flatMap((choice) => [
                      choice.divided === true &&
                        menu.separator(h.div.key(`divider-${choice.value}`).class('menu-divider')),
                      choice.submenu === undefined
                        ? item(choice)
                        : submenuItem(choice, choice.submenu),
                    ]),
                  ),
              ),
        )
    },
  })
}
