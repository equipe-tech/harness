import { Option } from 'effect'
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

const listMarker = ({ isOrdered, startNumber }: Markdown.List, index: number) =>
  isOrdered ? `${Option.getOrElse(startNumber, () => 1) + index}.` : '•'

const blockLines = (block: Markdown.Block): ReadonlyArray<string> => {
  switch (block._tag) {
    case 'Heading':
    case 'Paragraph':
      return [plainText(block.content)]
    case 'CodeBlock':
      return block.value.split('\n')
    case 'List':
      return block.items.map(({ blocks }, index) =>
        [listMarker(block, index), ...blocks.flatMap(blockLines)].join(' '),
      )
    case 'Blockquote':
      return block.blocks.flatMap(blockLines)
    case 'Table':
      return [block.headerRow, ...block.bodyRows].map(({ cells }) =>
        cells.map(({ content }) => plainText(content)).join(' '),
      )
    case 'Island':
    case 'ThematicBreak':
      return []
  }
}

export const blockText = (blocks: ReadonlyArray<Markdown.Block>) =>
  blocks
    .flatMap((block) =>
      blockLines(block).flatMap((line) => line.replaceAll(/\s+/gu, ' ').trim() || []),
    )
    .join('\n')
