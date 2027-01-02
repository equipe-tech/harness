import { highlightedParts, messageHighlights } from '@harness/contracts/message-highlight'
import type { MessageMatch } from '@harness/contracts/message-search'
import type { Html } from 'effect/ui/html'

export type Excerpt = Pick<MessageMatch, 'source' | 'snippet' | 'sentAt'> & {
  readonly query: string
}

export const messageExcerpt = <M>(h: Html.H<M>, { source, snippet, query }: Excerpt) =>
  h.span
    .class('palette-excerpt truncate')
    .children(
      h.span.class('palette-author').children(source === 'User' ? 'You: ' : 'Agent: '),
      ...highlightedParts(snippet, messageHighlights(snippet, query)).map((part) =>
        part.highlighted ? h.mark.children(part.text) : part.text,
      ),
    )
