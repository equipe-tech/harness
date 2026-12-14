import { Option } from 'effect'
import type { Markdown } from 'effect/ui/html'

import { referenceParts } from './github-links.ts'
import type { GitHubReference } from './github-links.ts'
import { messageFileTarget, proseFilePattern } from './message-file-target.ts'

type MessageLinkPart =
  | string
  | { readonly _tag: 'Url'; readonly url: string }
  | { readonly _tag: 'Reference'; readonly label: string; readonly reference: GitHubReference }

const urlPattern = /(?<![\w@/.-])https?:\/\/[^\s<>"'`]+/gu

const trailingPunctuation = '.,:;!?\'"*~'

const closingSurplus = (raw: string) => {
  const surplus = { ')': 0, ']': 0 }

  for (const char of raw) {
    if (char === ')' || char === ']') {
      surplus[char] += 1
    } else if (char === '(') {
      surplus[')'] -= 1
    } else if (char === '[') {
      surplus[']'] -= 1
    }
  }

  return surplus
}

const trimmedUrl = (raw: string) => {
  const surplus = closingSurplus(raw)
  let end = raw.length

  while (end > 0) {
    const last = raw.charAt(end - 1)

    if ((last === ')' || last === ']') && surplus[last] > 0) {
      surplus[last] -= 1
    } else if (!trailingPunctuation.includes(last)) {
      break
    }

    end -= 1
  }

  return raw.slice(0, end)
}

const withReferences = (text: string): ReadonlyArray<MessageLinkPart> =>
  referenceParts(text).map((part) =>
    typeof part === 'string' ? part : { _tag: 'Reference', ...part },
  )

export const messageLinkParts = (text: string): ReadonlyArray<MessageLinkPart> => {
  const parts: Array<MessageLinkPart> = []
  let offset = 0

  for (const match of text.matchAll(urlPattern)) {
    const url = trimmedUrl(match[0])

    if (URL.canParse(url) && url.length > 'https://'.length) {
      parts.push(...withReferences(text.slice(offset, match.index)), { _tag: 'Url', url })

      offset = match.index + url.length
    }
  }

  return [...parts, ...withReferences(text.slice(offset))].filter((part) => part !== '')
}

const references = new WeakMap<Markdown.Link, GitHubReference>()

export const linkReference = (link: Markdown.Link) => references.get(link)

const githubInlines = (node: Markdown.Text): ReadonlyArray<Markdown.Inline> => {
  const parts = referenceParts(node.value)

  if (parts.length === 1 && typeof parts[0] === 'string') {
    return [node]
  }

  return parts.map((part) => {
    if (typeof part === 'string') {
      return { _tag: 'Text', value: part }
    }

    const link: Markdown.Link = {
      _tag: 'Link',
      url: part.label,
      title: Option.none(),
      content: [{ _tag: 'Text', value: part.label }],
    }

    references.set(link, part.reference)

    return link
  })
}

const fileLink = (content: Markdown.Text | Markdown.InlineCode): Markdown.Inline =>
  messageFileTarget(content.value, true)
    ? { _tag: 'Link', url: content.value, title: Option.none(), content: [content] }
    : content

const textInlines = (node: Markdown.Text): ReadonlyArray<Markdown.Inline> => {
  const parts: Array<Markdown.Inline> = []
  let offset = 0

  for (const match of node.value.matchAll(proseFilePattern)) {
    if (match.index > offset) {
      parts.push(...githubInlines({ _tag: 'Text', value: node.value.slice(offset, match.index) }))
    }

    parts.push(fileLink({ _tag: 'Text', value: match[0] }))

    offset = match.index + match[0].length
  }

  if (offset === 0) {
    return githubInlines(node)
  }

  if (offset < node.value.length) {
    parts.push(...githubInlines({ _tag: 'Text', value: node.value.slice(offset) }))
  }

  return parts
}

const inlines = (nodes: ReadonlyArray<Markdown.Inline>): ReadonlyArray<Markdown.Inline> =>
  nodes.flatMap((node) => {
    switch (node._tag) {
      case 'Text':
        return textInlines(node)
      case 'InlineCode':
        return [fileLink(node)]
      case 'Emphasis':
      case 'Strong':
      case 'Strikethrough':
        return [{ ...node, content: inlines(node.content) }]
      default:
        return [node]
    }
  })

const tableRow = (row: Markdown.TableRow): Markdown.TableRow => ({
  ...row,
  cells: row.cells.map((cell) => ({ ...cell, content: inlines(cell.content) })),
})

const listItem = (item: Markdown.ListItem): Markdown.ListItem => ({
  ...item,
  blocks: blocks(item.blocks),
})

const block = (node: Markdown.Block): Markdown.Block => {
  switch (node._tag) {
    case 'Paragraph':
    case 'Heading':
      return { ...node, content: inlines(node.content) }
    case 'List': {
      const [first, ...rest] = node.items

      return { ...node, items: [listItem(first), ...rest.map(listItem)] }
    }
    case 'Blockquote':
    case 'Island':
      return { ...node, blocks: blocks(node.blocks) }
    case 'Table':
      return { ...node, headerRow: tableRow(node.headerRow), bodyRows: node.bodyRows.map(tableRow) }
    default:
      return node
  }
}

function blocks(nodes: ReadonlyArray<Markdown.Block>): ReadonlyArray<Markdown.Block> {
  return nodes.map(block)
}

export const withReferenceLinks = (document: Markdown.Document): Markdown.Document => ({
  blocks: blocks(document.blocks),
})
