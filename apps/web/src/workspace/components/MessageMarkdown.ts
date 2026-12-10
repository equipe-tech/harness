import type { ThreadId } from '@harness/contracts/ids'
import { Option } from 'effect'
import type { HttpClient } from 'effect/http'
import { Markdown, MarkdownParser } from 'effect/ui/html'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { boundedMemo } from '../bounded-memo.ts'
import { isGitHubUrl } from '../github-links.ts'
import { linkReference, withReferenceLinks } from '../message-links.ts'
import { CodeBlock } from './CodeBlock.ts'
import { externalLink, outbound } from './ExternalLink.ts'
import { GitHubLink } from './GitHubLink.ts'

const parsedMessage = boundedMemo(400_000, (text) =>
  withReferenceLinks(MarkdownParser.parseMarkdownLenient(text, { islands: {} }).document),
)

const alignments: Record<Markdown.Alignment, string | undefined> = {
  None: undefined,
  Left: 'align-left',
  Center: 'align-center',
  Right: 'align-right',
}

const plainText = (nodes: ReadonlyArray<Markdown.Inline>): string =>
  nodes
    .map((node) => {
      switch (node._tag) {
        case 'Text':
        case 'InlineCode':
          return node.value
        case 'HardBreak':
          return ' '
        case 'Image':
          return node.alt
        default:
          return plainText(node.content)
      }
    })
    .join('')

type Views<M> = Markdown.Views<M, HttpClient.HttpClient>

const linkView = <M>(thread: ThreadId, scope: string): Views<M>['Link'] => {
  let occurrence = 0

  return (h, link, content) => {
    const key = `${scope}-link-${occurrence++}`
    const reference = linkReference(link)

    if (reference !== undefined) {
      return GitHubLink(h, {
        key,
        props: { thread, label: plainText(link.content), source: { _tag: 'Reference', reference } },
      })
    }

    if (isGitHubUrl(link.url)) {
      return GitHubLink(h, {
        key,
        props: { thread, label: plainText(link.content), source: { _tag: 'Url', url: link.url } },
      })
    }

    return externalLink(h, link.url, content, Option.getOrUndefined(link.title))
  }
}

const views = <M>(thread: ThreadId, scope: string): Partial<Views<M>> => ({
  Link: linkView<M>(thread, scope),
  Image: (h, { url, alt }) => h.a.attrs({ ...outbound, href: url }).children(alt || url),
  CodeBlock: (h, { language, value }, occurrence) =>
    CodeBlock(h, {
      key: `code-${occurrence}`,
      props: { language: Option.getOrNull(language), code: value },
    }),
  ListItem: (h, { checked }, blocks) =>
    Option.match(checked, {
      onNone: () => h.li.children(blocks),
      onSome: (done) =>
        h.li.class('task').children(
          h.span
            .class('task-box')
            .attrs({
              role: 'checkbox',
              'aria-checked': done ? 'true' : 'false',
              'aria-disabled': 'true',
            })
            .children(done && icon(h, 'check')),
          h.div.class('task-text').children(blocks),
        ),
    }),
  Table: (h, _table, headerRow, bodyRows) =>
    h.div
      .class('markdown-table')
      .children(h.table.children(h.thead.children(headerRow), h.tbody.children(bodyRows))),
  TableCell: (h, _cell, content, alignment, isHeader) =>
    (isHeader ? h.th : h.td).class(alignments[alignment]).children(content),
})

export const messageMarkdown = <M>(h: Html.H<M>, thread: ThreadId, scope: string, text: string) =>
  h.div
    .class('markdown')
    .children(Markdown.viewBlocks(h, parsedMessage(text), { views: views(thread, scope) }))
