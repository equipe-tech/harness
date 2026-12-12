import type { Html } from 'effect/ui/html'
import { Menu } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

export type AccountAction = 'MakeDefault' | 'SignOut'

type AccountMenu<M> = {
  readonly id: string
  readonly label: string
  readonly open: boolean
  readonly isDefault: boolean
  readonly busy: boolean
  readonly changedOpen: (open: boolean) => M
  readonly picked: (action: AccountAction) => M
}

const actions: ReadonlyArray<{ readonly value: AccountAction; readonly label: string }> = [
  { value: 'MakeDefault', label: 'Make default' },
  { value: 'SignOut', label: 'Sign out' },
]

const isAction = (value: string | undefined): value is AccountAction =>
  actions.some((action) => action.value === value)

export const accountMenu = <M>(h: Html.H<M>, options: AccountMenu<M>) => {
  const choices = actions.filter(({ value }) => !(options.isDefault && value === 'MakeDefault'))

  return Menu(h, {
    key: `${options.id}-menu`,
    props: {
      disabled: options.busy,
      open: options.open,
      items: choices.map(({ value, label }) => ({ value, label, disabled: options.busy })),
      id: options.id,
      side: 'bottom',
      align: 'end',
      sideOffset: 6,
    },
    onEmit: {
      RequestedOpen: () => options.changedOpen(true),
      RequestedClose: () => options.changedOpen(false),
      Picked: ({ value }) => (isAction(value) ? options.picked(value) : undefined),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    },
    view: (menu) =>
      h.div.class('account-menu').children(
        menu
          .trigger({
            element: h.button
              .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
              .attrs({
                'aria-label': `Options for ${options.label}`,
                title: 'Account options',
              }),
          })
          .children(icon(h, 'more')),
        menu.positioner(h.div.class('menu-positioner')).children(
          menu.popup(h.div.class('menu account-menu-popup')).children(
            choices.map((choice) =>
              menu
                .item({
                  element: h.div
                    .key(choice.value)
                    .class(choice.value === 'SignOut' ? 'menu-item menu-item-danger' : 'menu-item'),
                  value: choice.value,
                })
                .children(h.span.class('truncate').children(choice.label)),
            ),
          ),
        ),
      ),
  })
}
