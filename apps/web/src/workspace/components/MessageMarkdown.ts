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
import { MarkdownTable } from './MarkdownTable.ts'

const parsedMessage = boundedMemo(400_000, (text) =>
  withReferenceLinks(MarkdownParser.parseMarkdownLenient(text, { islands: {} }).document),
)

const alignments: Record<Markdown.Alignment, string | undefined> = {
  None: undefined,
  Left: 'align-left',
  Center: 'align-center',
  Right: 'align-right',
}

type Views<M> = Markdown.Views<M, HttpClient.HttpClient>

const linkView = <M>(thread: ThreadId, scope: string): Views<M>['Link'] => {
  let occurrence = 0

  return (h, link, content) => {
    const key = `${scope}-link-${occurrence++}`
    const reference = linkReference(link)

    const title = Option.getOrUndefined(link.title)

    if (reference !== undefined || isGitHubUrl(link.url)) {
      return GitHubLink(h, {
        key,
        props: {
          thread,
          title,
          source:
            reference === undefined
              ? { _tag: 'Url', url: link.url }
              : { _tag: 'Reference', reference },
        },
        slots: { label: content },
      })
    }

    return externalLink(h, link.url, content, title)
  }
}

const tableView = <M>(scope: string): Views<M>['Table'] => {
  let occurrence = 0

  return (h, _table, headerRow, bodyRows) =>
    MarkdownTable(h, {
      key: `${scope}-table-${occurrence++}`,
      props: {},
      slots: { rows: [h.thead.children(headerRow), h.tbody.children(bodyRows)] },
    })
}

const views = <M>(thread: ThreadId, scope: string, slot: number): Partial<Views<M>> => ({
  Link: linkView<M>(thread, scope),
  Image: (h, { url, alt }) => h.a.attrs({ ...outbound, href: url }).children(alt || url),
  CodeBlock: (h, { language, value }, occurrence) =>
    CodeBlock(h, {
      key: `code-${scope}-${occurrence}`,
      props: { language: Option.getOrNull(language), code: value, block: `${slot}:${occurrence}` },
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
  Table: tableView<M>(scope),
  TableCell: (h, _cell, content, alignment, isHeader) =>
    (isHeader ? h.th : h.td).class(alignments[alignment]).children(content),
})

export const messageMarkdown = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  scope: string,
  text: string,
  slot: number,
) =>
  h.div.class('markdown').children(
    Markdown.viewBlocks(h, parsedMessage(text), {
      views: views(thread, `${thread}-${scope}`, slot),
    }),
  )
