import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { attachmentSize } from '../attachment-files.ts'

export const attachedFile = <M>(
  h: Html.H<M>,
  { name, size }: { readonly name: string; readonly size: number },
) => [
  icon(h, 'file'),
  h.span
    .class('attached-file-text')
    .children(
      h.span
        .class('attached-file-name truncate')
        .attrs({ dir: 'auto', title: name })
        .children(name),
      h.span.class('attached-file-size').children(attachmentSize(size)),
    ),
]
