import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import { Menu } from 'effect/ui/kit'

import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

export type Choice<M> = {
  readonly value: string
  readonly label: string
  readonly icon?: IconName
  readonly message: M | undefined
  readonly disabled?: boolean | undefined
  readonly danger?: boolean
  readonly divided?: boolean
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
    title = label,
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
  const byValue = new Map(choices.map((choice) => [choice.value, choice.message]))

  return Menu(h, {
    key,
    props: {
      id,
      disabled,
      open,
      items: choices.map((choice) => ({
        value: choice.value,
        label: choice.label,
        disabled: choice.disabled === true,
      })),
      side,
      align: 'end',
      sideOffset,
    },
    onEmit: {
      RequestedOpen: () => changed(true),
      RequestedClose: () => changed(false),
      Picked: ({ value }) => byValue.get(value),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    },
    view: (menu) =>
      h.span.class(wrapperClass).children(
        menu
          .trigger({ element: h.button.class(look).attrs({ 'aria-label': label, title }) })
          .children(content),
        menu.mounted &&
          menu.positioner(h.div.class('menu-positioner')).children(
            menu.popup(h.div.class('menu', menuClass)).children(
              choices.flatMap((choice) => [
                ...(choice.divided === true
                  ? [menu.separator(h.div.key(`divider-${choice.value}`).class('menu-divider'))]
                  : []),
                menu
                  .item({
                    element: h.div
                      .key(choice.value)
                      .class('menu-item', choice.danger === true && 'menu-item-danger'),
                    value: choice.value,
                  })

                  .children(
                    choice.icon !== undefined && icon(h, choice.icon),
                    h.span.class('truncate').children(choice.label),
                  ),
              ]),
            ),
          ),
      ),
  })
}
