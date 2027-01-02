import { citationLabel } from '@harness/contracts/assistant-citation'
import type { RepliedResponse } from '@harness/contracts/replied-response'
import type { Html } from 'effect/ui/html'

import { flat } from './CitationCard.ts'
import type { FollowCitation } from './CitationCard.ts'

export const replyCard = <M>(
  h: Html.H<M>,
  response: RepliedResponse,
  follow: FollowCitation<M> | undefined,
) => {
  const content = h.span
    .class('citation-card-text')
    .attr('dir', 'auto')
    .children(flat(response.text))

  return h.span.class('citation-sent').children(
    follow === undefined
      ? h.span.class('citation-card').children(content)
      : h.button
          .class('citation-card')
          .attrs({
            type: 'button',
            'aria-label': `Go to the response this replies to: ${citationLabel(response)}`,
          })
          .on('click', () => follow(response))
          .children(content),
  )
}
