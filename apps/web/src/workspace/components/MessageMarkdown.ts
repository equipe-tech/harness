import { Option } from 'effect'
import { Markdown, MarkdownParser } from 'effect/ui/html'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { boundedMemo } from '../bounded-memo.ts'
import { CodeBlock } from './CodeBlock.ts'

const parsedMessage = boundedMemo(
  400_000,
  (text) => MarkdownParser.parseMarkdownLenient(text, { islands: {} }).document,
)

const alignments: Record<Markdown.Alignment, string | undefined> = {
  None: undefined,
  Left: 'align-left',
  Center: 'align-center',
  Right: 'align-right',
}

const outbound = { target: '_blank', rel: 'noreferrer' }

const views = <M>(scope: string): Partial<Markdown.Views<M>> => ({
  Link: (h, { url, title }, content) =>
    h.a.attrs({ ...outbound, href: url, title: Option.getOrUndefined(title) }).children(content),
  Image: (h, { url, alt }) => h.a.attrs({ ...outbound, href: url }).children(alt || url),
  CodeBlock: (h, { language, value }, occurrence) =>
    CodeBlock(h, {
      key: `code-${scope}-${occurrence}`,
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

export const messageMarkdown = <M>(h: Html.H<M>, text: string, scope: string) =>
  h.div
    .class('markdown')
    .children(Markdown.viewBlocks(h, parsedMessage(text), { views: views(scope) }))
