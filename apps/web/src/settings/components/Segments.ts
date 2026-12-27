import { String as Str } from 'effect'
import type { Schema } from 'effect'
import type { Html } from 'effect/ui/html'
import { makeRadioGroup } from 'effect/ui/kit'

export const segments = <V extends string, M>(
  options: Schema.Codec<V, string> & { readonly literals: ReadonlyArray<V> },
  label: string,
  picked: (value: V) => M,
) => {
  const Group = makeRadioGroup({ value: options })
  const items = options.literals.map((value) => ({ value }))

  return (h: Html.H<M>, selected: V, names?: Partial<Record<V, string>>) =>
    Group(h, {
      key: label,
      props: { value: selected, items },
      onEmit: { Picked: ({ value }) => picked(value) },
      view: (radios) =>
        radios.root(h.div.class('segmented').attr('aria-label', label)).children(
          items.map(({ value }) =>
            radios
              .radio({
                element: h.button.key(value).attr('type', 'button').class('segmented-item'),
                value,
              })
              .children(names?.[value] ?? Str.capitalize(value)),
          ),
        ),
    })
}
