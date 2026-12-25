import type { ThreadId } from '@harness/contracts/ids'
import { Option } from 'effect'
import type { HttpClient } from 'effect/http'
import { Markdown } from 'effect/ui/html'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { assistantMarkdown, parseAssistantMarkdown } from '../assistant-markdown.ts'
import { isGitHubUrl } from '../github-links.ts'
import { messageFileTarget } from '../message-file-target.ts'
import { linkReference } from '../message-links.ts'
import { mayLinkThread, threadLinkTarget } from '../thread-reference-links.ts'
import { CodeBlock } from './CodeBlock.ts'
import { externalLink, outbound } from './ExternalLink.ts'
import { GitHubLink } from './GitHubLink.ts'
import { MarkdownTable } from './MarkdownTable.ts'
import { MathFormula } from './MathFormula.ts'
import { MermaidBlock } from './MermaidBlock.ts'
import { MessageFileLink } from './MessageFileLink.ts'
import { threadChip } from './ThreadLink.ts'
import type { ThreadLinks } from './ThreadLink.ts'

const alignments: Record<Markdown.Alignment, string | undefined> = {
  None: undefined,
  Left: 'align-left',
  Center: 'align-center',
  Right: 'align-right',
}

type Views<M> = Markdown.Views<M, HttpClient.HttpClient>

const plainText = (content: ReadonlyArray<Markdown.Inline>): string =>
  content
    .map((inline) => {
      switch (inline._tag) {
        case 'Text':
        case 'InlineCode':
          return inline.value
        case 'Emphasis':
        case 'Strong':
        case 'Strikethrough':
          return plainText(inline.content)
        default:
          return ' '
      }
    })
    .join('')

type Origin = 'Thread' | 'Agent' | 'UnlistedAgent' | 'GitHub'

const origins: Record<
  Origin,
  { readonly files: 'Inline' | 'Preview' | 'Text'; readonly threads: boolean }
> = {
  Thread: { files: 'Inline', threads: true },
  Agent: { files: 'Preview', threads: true },
  UnlistedAgent: { files: 'Text', threads: true },
  GitHub: { files: 'Text', threads: false },
}

const isWebUrl = (url: string) => /^https?:$/u.test(URL.parse(url)?.protocol ?? '')

const linkView = <M>(
  thread: ThreadId,
  scope: string,
  origin: Origin,
  links: ThreadLinks<M> | undefined,
): Views<M>['Link'] => {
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
          text: plainText(link.content),
          source:
            reference === undefined
              ? { _tag: 'Url', url: link.url }
              : { _tag: 'Reference', reference },
        },
        slots: { label: content },
      })
    }

    const linked = origins[origin].threads ? threadLinkTarget(link.url) : undefined

    if (linked !== undefined) {
      return threadChip(h, linked, links, content)
    }

    if (origins[origin].files === 'Text' && !isWebUrl(link.url)) {
      return h.span.attr('title', title).children(content)
    }

    const target = messageFileTarget(link.url)

    return target
      ? MessageFileLink(h, { key, props: { thread, ...target, title }, slots: { label: content } })
      : externalLink(h, link.url, content, title)
  }
}

type Parsed = ReturnType<typeof assistantMarkdown>

const imageView = <M>(
  thread: ThreadId,
  scope: string,
  streaming: boolean,
  parsed: Parsed,
  origin: Origin,
  links: ThreadLinks<M> | undefined,
): Views<M>['Image'] => {
  const { files, threads } = origins[origin]
  const inline = files === 'Inline' && !streaming
  let occurrence = 0

  return (h, { url, alt, title }) => {
    const label = parsed.restore(alt || url)

    const linked = threads ? threadLinkTarget(url) : undefined

    if (linked !== undefined) {
      return threadChip(h, linked, links, label)
    }

    if (files === 'Text' && !isWebUrl(url)) {
      return h.span.children(label)
    }

    const target = messageFileTarget(url)

    return target
      ? MessageFileLink(h, {
          key: `${scope}-image-${occurrence++}`,
          props: {
            thread,
            ...target,
            image: inline && /\.(?:a?png|jpe?g|gif|webp|avif|bmp|ico)$/iu.test(target.path),
            alt: label,
            title: Option.getOrUndefined(title),
          },
          slots: { label },
        })
      : h.a.attrs({ ...outbound, href: url }).children(label)
  }
}

const formulaView = <M>(scope: string, parsed: Parsed): Views<M>['Text'] => {
  let occurrence = 0

  return (h, { value }) => {
    if (!value.includes('\uE000')) {
      return value
    }

    return h.span.children(
      parsed
        .parts(value)
        .map((part) =>
          typeof part === 'string'
            ? part
            : MathFormula(h, { key: `${scope}-formula-${occurrence++}`, props: part }),
        ),
    )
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

const views = <M>(
  thread: ThreadId,
  scope: string,
  slot: number,
  streaming: boolean,
  parsed: Parsed,
  origin: Origin,
  links: ThreadLinks<M> | undefined,
): Partial<Views<M>> => ({
  Link: linkView<M>(thread, scope, origin, links),
  Image: imageView<M>(thread, scope, streaming, parsed, origin, links),
  Text: formulaView<M>(scope, parsed),
  CodeBlock: (h, { language, value }, occurrence) => {
    const block = `${slot}:${occurrence}`
    const key = `code-${scope}-${occurrence}`
    const name = Option.getOrNull(language)
    const code = parsed.restore(value)

    return !streaming && name?.toLowerCase() === 'mermaid'
      ? MermaidBlock(h, { key, props: { code, block } })
      : CodeBlock(h, {
          key,
          props: { language: name, code, block },
        })
  },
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

const markdownView = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  scope: string,
  text: string,
  slot: number,
  origin: Origin,
  links?: ThreadLinks<M>,
) => {
  const streaming = scope === 'streaming'
  const parsed = streaming ? parseAssistantMarkdown(text) : assistantMarkdown(text)

  return h.div.class('markdown').children(
    Markdown.viewBlocks(h, parsed.document, {
      views: views(thread, `${thread}-${scope}`, slot, streaming, parsed, origin, links),
    }),
  )
}

export const messageMarkdown = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  scope: string,
  text: string,
  slot: number,
  origin: Origin = 'Thread',
  links?: ThreadLinks<M>,
) =>
  scope === 'streaming'
    ? h.div.children(
        h.lazy(
          markdownView<M>,
          thread,
          scope,
          text,
          slot,
          origin,
          mayLinkThread(text) ? links : undefined,
        ),
      )
    : markdownView(h, thread, scope, text, slot, origin, links)
