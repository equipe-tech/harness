import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

export const settingsSection = <M, const C extends ReadonlyArray<View.Input<M, unknown>>>(
  h: Html.H<M>,
  { id, title }: { readonly id: string; readonly title: string },
  ...children: C
) =>
  h.section
    .class('settings-section')
    .attr('aria-labelledby', id)
    .children(h.h2.class('settings-section-title').attr('id', id).children(title), ...children)
