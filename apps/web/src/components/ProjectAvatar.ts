import type { Html } from 'effect/ui/html'

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

export const projectAvatar = <M>(h: Html.H<M>, name: string) =>
  h.span
    .class('avatar')
    .attr('aria-hidden', 'true')
    .children(graphemes.segment(name).containing(0)?.segment.toUpperCase())
