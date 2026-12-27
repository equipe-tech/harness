import type { Markdown } from 'effect/ui/html'

export const plainText = (content: ReadonlyArray<Markdown.Inline>): string =>
  content
    .map((inline) => {
      switch (inline._tag) {
        case 'Text':
        case 'InlineCode':
          return inline.value
        case 'Emphasis':
        case 'Strong':
        case 'Strikethrough':
        case 'Link':
          return plainText(inline.content)
        default:
          return ' '
      }
    })
    .join('')
