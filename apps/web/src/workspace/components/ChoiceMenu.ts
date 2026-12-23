import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import { Menu } from 'effect/ui/kit'

import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

export type Choice<M> = {
  readonly value: string
  readonly label: string
  readonly icon: IconName
  readonly message: M | undefined
  readonly disabled: boolean
}

type ChoiceMenu<M> = {
  readonly key: string
  readonly open: boolean
  readonly label: string
  readonly title?: string
  readonly look: string
  readonly side?: 'top' | 'bottom'
  readonly content: View.Input<M>
  readonly choices: ReadonlyArray<Choice<M>>
  readonly changed: (open: boolean) => M
}

export const choiceMenu = <M>(
  h: Html.H<M>,
  {
    key,
    open,
    label,
    title = label,
    look,
    side = 'bottom',
    content,
    choices,
    changed,
  }: ChoiceMenu<M>,
) => {
  const byValue = new Map(choices.map((choice) => [choice.value, choice.message]))

  return Menu(h, {
    key,
    props: {
      open,
      items: choices.map(({ value, label: name, disabled }) => ({ value, label: name, disabled })),
      side,
      align: 'end',
      sideOffset: 4,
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
      h.span.class('pull-request-menu').children(
        menu
          .trigger({ element: h.button.class(look).attrs({ 'aria-label': label, title }) })
          .children(content),
        menu.mounted &&
          menu.positioner(h.div.class('menu-positioner')).children(
            menu.popup(h.div.class('menu thread-row-menu')).children(
              choices.map((choice) =>
                menu
                  .item({
                    element: h.div.key(choice.value).class('menu-item'),
                    value: choice.value,
                  })
                  .children(icon(h, choice.icon), h.span.class('truncate').children(choice.label)),
              ),
            ),
          ),
      ),
  })
}
