import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'
import type { makeSelect, SelectItem } from 'effect/ui/kit'

import { icon } from '#components/Icon'

type Select<V extends string> = ReturnType<typeof makeSelect<V>>

type SelectOptions<V extends string, M> = {
  readonly key: string
  readonly labelledBy: string
  readonly describedBy?: string | undefined
  readonly disabled?: boolean
  readonly open: boolean
  readonly value: V
  readonly items: ReadonlyArray<SelectItem<V>>
  readonly groupLabel?: (value: V) => string | undefined
  readonly preview?: (value: V) => View.Content<M, never>
  readonly picked: (value: V) => M
  readonly changedOpen: (open: boolean) => M
}

export const settingsSelect = <V extends string, M>(
  h: Html.H<M>,
  select: Select<V>,
  {
    key,
    labelledBy,
    describedBy,
    disabled,
    open,
    value,
    items,
    preview,
    groupLabel,
    picked,
    changedOpen,
  }: SelectOptions<V, M>,
) =>
  select(h, {
    key,
    props: {
      open,
      value,
      items,
      disabled,
      id: `${key}-select`,
      side: 'bottom',
      align: 'end',
      sideOffset: 6,
    },
    onEmit: {
      Picked: (event) => (typeof event.value === 'string' ? picked(event.value) : undefined),
      RequestedOpen: () => changedOpen(true),
      RequestedClose: () => changedOpen(false),
      Settled: () => undefined,
    },
    view: (parts) =>
      h.div.class('settings-select').children(
        parts
          .trigger(
            h.button.class('settings-select-trigger').attrs({
              type: 'button',
              'aria-labelledby': labelledBy,
              'aria-describedby': describedBy,
            }),
          )
          .children(
            preview?.(value),
            parts.value(h.span.class('truncate')),
            h.span.class('selector-chevron').children(icon(h, 'chevronDown')),
          ),
        parts.positioner(h.div.class('menu-positioner')).children(
          parts.popup(h.div.class('menu settings-select-menu')).children(
            items.flatMap((item) => {
              const label = groupLabel?.(item.value)

              return [
                label &&
                  h.div
                    .key('group-' + label)
                    .class('menu-group-label')
                    .attr('aria-hidden', 'true')
                    .children(label),
                parts
                  .item({
                    element: h.div.key(item.value).class('menu-item'),
                    value: item.value,
                  })
                  .children(
                    open && preview?.(item.value),
                    parts.itemText(h.div.class('truncate')).children(item.label),
                    parts
                      .itemIndicator({ element: h.span.class('menu-check'), value: item.value })
                      ?.children(icon(h, 'check')),
                  ),
              ]
            }),
          ),
        ),
      ),
  })

type SelectRowOptions<V extends string, M> = Omit<
  SelectOptions<V, M>,
  'labelledBy' | 'describedBy'
> & {
  readonly detail?: string
  readonly detailClass?: string
}

export const settingsSelectRow = <V extends string, M>(
  h: Html.H<M>,
  label: string,
  select: Select<V>,
  { detail, detailClass, ...options }: SelectRowOptions<V, M>,
) => {
  const title = h.span.class('settings-row-title').attr('id', options.key).children(label)
  const describedBy = detail === undefined ? undefined : `${options.key}-detail`

  return h.div
    .class('settings-row')
    .children(
      detail === undefined
        ? title
        : h.div
            .class('settings-row-text')
            .children(
              title,
              h.span
                .class('settings-row-detail', detailClass)
                .attr('id', describedBy)
                .children(detail),
            ),
      settingsSelect(h, select, { ...options, labelledBy: options.key, describedBy }),
    )
}
