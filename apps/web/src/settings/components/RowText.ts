import type { Html } from 'effect/ui/html'

type RowText = {
  readonly id?: string
  readonly title: string
  readonly detail: string
}

export const rowText = <M>(h: Html.H<M>, { id, title, detail }: RowText) =>
  h.div.class('settings-row-text').children(
    h.span.class('settings-row-title').attr('id', id).children(title),
    h.span
      .class('settings-row-detail')
      .attr('id', id && `${id}-detail`)
      .children(detail),
  )
