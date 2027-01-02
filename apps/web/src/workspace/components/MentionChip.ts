import type { Mention } from '@harness/contracts/mention'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { fileName } from '../file-mentions.ts'
import { PreviewImage } from './PreviewImage.ts'

type MentionPart = string | { readonly mention: Mention; readonly label: string }

export const mentionParts = (
  text: string,
  mentions: ReadonlyArray<Mention>,
): ReadonlyArray<MentionPart> => {
  const parts: Array<MentionPart> = []
  let offset = 0

  for (const mention of mentions) {
    parts.push(text.slice(offset, mention.start), {
      mention,
      label: text.slice(mention.start, mention.end),
    })

    offset = mention.end
  }

  return [...parts, text.slice(offset)].filter((part) => part !== '')
}

export const mentionChipClass = 'mention-chip'

export const mentionLabel = ({ mention: { target }, label }: Exclude<MentionPart, string>) => {
  switch (target._tag) {
    case 'Image':
      return label
    case 'File':
      return fileName(target.path)
    case 'Skill':
      return target.name
    default:
      return label.slice(1)
  }
}

type ReferenceKind = 'file' | 'conversation' | 'tool'

export const referenceKinds = {
  Image: 'file',
  File: 'file',
  Worker: 'conversation',
  Thread: 'conversation',
  Group: 'conversation',
  Skill: 'tool',
} satisfies Record<Mention['target']['_tag'], ReferenceKind>

export const mentionThumbnailClass = 'mention-thumbnail'

export const mentionChip = <M, I extends View.Input<M>>(
  h: Html.H<M>,
  kind: ReferenceKind,
  icon: I,
  label: string,
  title?: string,
) =>
  h.span
    .class(mentionChipClass)
    .attrs({ title, 'data-reference': kind })
    .children(icon, h.span.children(label))

export const mentionThumbnail = <M>(h: Html.H<M>, file: Blob | undefined, failed: M) =>
  h.span
    .class(mentionThumbnailClass)
    .attr('aria-hidden', 'true')
    .children(
      file !== undefined &&
        h.img.attrs({ alt: '' }).on('error', failed).onMount(PreviewImage({ file })),
    )
