import type { Html } from 'effect/ui/html'
import { Menu } from 'effect/ui/kit'

import { badgeClass } from '#components/Badge'
import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

type Option<M> = {
  readonly value: string
  readonly label: string
  readonly icon: IconName
  readonly key: string
  readonly message: M
  readonly danger?: boolean
}

type ThreadOptions<M> = {
  readonly open: boolean
  readonly archived: boolean
  readonly busy: boolean
  readonly archiveDisabled: boolean
  readonly changedOpen: (open: boolean) => M
  readonly archive: M
  readonly unarchive: M
  readonly remove: M
}

const shortcutBadge = badgeClass({ variant: 'outline', size: 'sm', glyph: true })

export const threadOptions = <M>(h: Html.H<M>, options: ThreadOptions<M>) => {
  const choices: ReadonlyArray<Option<M>> = [
    options.archived
      ? {
          value: 'unarchive',
          label: 'Unarchive',
          icon: 'unarchive',
          key: 'u',
          message: options.unarchive,
        }
      : { value: 'archive', label: 'Archive', icon: 'archive', key: 'a', message: options.archive },
    {
      value: 'delete',
      label: 'Delete',
      icon: 'trash',
      key: 'd',
      message: options.remove,
      danger: true,
    },
  ]

  const disabled = (value: string) => (value === 'delete' ? options.busy : options.archiveDisabled)
  const enabled = choices.filter(({ value }) => !disabled(value))
  const byValue = new Map(enabled.map((choice) => [choice.value, choice.message]))
  const byKey = new Map(enabled.map((choice) => [choice.key, choice.message]))

  return Menu(h, {
    key: 'thread-options',
    props: {
      open: options.open,
      items: choices.map(({ value, label }) => ({
        value,
        label,
        disabled: disabled(value),
      })),
      id: 'thread-options',
      side: 'bottom',
      align: 'end',
      sideOffset: 6,
    },
    onEmit: {
      RequestedOpen: () => options.changedOpen(true),
      RequestedClose: () => options.changedOpen(false),
      Picked: ({ value }) => byValue.get(value),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    },
    view: (menu) =>
      h.div.class('thread-options').children(
        menu
          .trigger({
            element: h.button
              .class(buttonClass({ variant: 'ghost', iconOnly: true }))
              .attrs({ 'aria-label': 'Thread options', title: 'Thread options' }),
          })
          .children(icon(h, 'more')),
        menu.positioner(h.div.class('menu-positioner')).children(
          menu
            .popup(
              h.div
                .class('menu thread-options-menu')
                .on('keydown', ({ key, ctrl, meta, alt }) =>
                  ctrl || meta || alt ? undefined : byKey.get(key.toLowerCase()),
                ),
            )
            .children(
              choices.map((choice) =>
                menu
                  .item({
                    element: h.div
                      .key(choice.value)
                      .class(choice.danger === true ? 'menu-item menu-item-danger' : 'menu-item'),
                    value: choice.value,
                  })
                  .children(
                    icon(h, choice.icon),
                    h.span.class('truncate').children(choice.label),
                    h.kbd
                      .class(shortcutBadge, 'menu-shortcut')
                      .attr('aria-hidden', 'true')
                      .children(choice.key.toUpperCase()),
                  ),
              ),
            ),
        ),
      ),
  })
}
