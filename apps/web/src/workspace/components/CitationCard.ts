import { citationLabel } from '@harness/contracts/assistant-citation'
import type { AssistantCitation } from '@harness/contracts/assistant-citation'
import type { Html } from 'effect/ui/html'

export type FollowCitation<M> = (citation: AssistantCitation) => M

export const flat = (text: string) => text.replaceAll(/\s+/gu, ' ')

const passage = <M>(h: Html.H<M>, { text, prefix, suffix }: AssistantCitation) =>
  h.span
    .class('citation-card-text')
    .attr('dir', 'auto')
    .children(
      prefix !== '' && `…${flat(prefix)}`,
      prefix === '' && suffix === '' ? flat(text) : h.mark.children(flat(text)),
      suffix !== '' && `${flat(suffix)}…`,
    )

export const citationCard = <M>(
  h: Html.H<M>,
  citation: AssistantCitation,
  follow: FollowCitation<M> | undefined,
) => {
  const { comment, ...quoted } = citation
  const content = passage(h, citation)

  return h.span.class('citation-sent').children(
    follow === undefined
      ? h.span.class('citation-card').children(content)
      : h.button
          .class('citation-card')
          .attrs({
            type: 'button',
            'aria-label': `Go to quoted response: ${citationLabel(quoted)}`,
          })
          .on('click', () => follow(citation))
          .children(content),
    comment !== undefined &&
      h.span.class('citation-card-comment').attr('dir', 'auto').children(comment),
  )
}
