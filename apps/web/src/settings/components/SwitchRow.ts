import type { Html } from 'effect/ui/html'
import { Switch } from 'effect/ui/kit'

type SwitchRow<M> = {
  readonly id: string
  readonly title: string
  readonly detail: string
  readonly checked: boolean
  readonly disabled?: boolean
  readonly dimmed?: boolean
  readonly toggled: (checked: boolean) => M
}

export const switchRow = <M>(h: Html.H<M>, row: SwitchRow<M>) =>
  h.div
    .class('settings-row')
    .attr('data-disabled', row.dimmed === true ? '' : undefined)
    .children(
      h.div
        .class('settings-row-text')
        .children(
          h.span.class('settings-row-title').attr('id', row.id).children(row.title),
          h.span.class('settings-row-detail').attr('id', `${row.id}-detail`).children(row.detail),
        ),
      Switch(h, {
        props: { checked: row.checked, disabled: row.disabled },
        onToggle: ({ checked }) => row.toggled(checked),
        view: (parts) =>
          parts
            .root(
              h.button.class('switch').attrs({
                type: 'button',
                'aria-labelledby': row.id,
                'aria-describedby': `${row.id}-detail`,
              }),
            )
            .children(parts.thumb(h.span.class('switch-thumb'))),
      }),
    )
