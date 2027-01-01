import type { ThreadId } from '@harness/contracts/ids'
import { Option } from 'effect'
import type { HttpClient } from 'effect/http'
import { Markdown } from 'effect/ui/html'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { assistantMarkdown, parseStreamingMarkdown, plainMarkdown } from '../assistant-markdown.ts'
import { isGitHubUrl, needsRemote } from '../github-links.ts'
import { plainText } from '../markdown-text.ts'
import { messageFileTarget } from '../message-file-target.ts'
import { linkReference } from '../message-links.ts'
import { threadLinkTarget } from '../thread-reference-links.ts'
import { CodeBlock } from './CodeBlock.ts'
import { externalLink, outbound } from './ExternalLink.ts'
import { figureView } from './Figure.ts'
import { gitHubLink } from './GitHubLink.ts'
import { MarkdownTable } from './MarkdownTable.ts'
import { MathFormula } from './MathFormula.ts'
import { MermaidBlock } from './MermaidBlock.ts'
import { MessageFileLink } from './MessageFileLink.ts'
import { proposalText } from './ProposalText.ts'
import { threadChip } from './ThreadLink.ts'
import type { PickThread } from './ThreadLink.ts'

const alignments: Record<Markdown.Alignment, string | undefined> = {
  None: undefined,
  Left: 'align-left',
  Center: 'align-center',
  Right: 'align-right',
}

type Views<M> = Markdown.Views<M, HttpClient.HttpClient>

export type Origin =
  | 'Thread'
  | 'HiddenPreview'
  | 'Worker'
  | 'Agent'
  | 'UnlistedAgent'
  | 'GitHub'
  | 'Proposal'

const origins: Record<
  Origin,
  {
    readonly files: 'Inline' | 'Deferred' | 'Preview' | 'Text'
    readonly threads: boolean
    readonly pages: boolean
    readonly bareReferences: boolean
  }
> = {
  Thread: { files: 'Inline', threads: true, pages: true, bareReferences: false },
  HiddenPreview: { files: 'Deferred', threads: true, pages: true, bareReferences: false },
  Worker: { files: 'Inline', threads: true, pages: false, bareReferences: false },
  Agent: { files: 'Preview', threads: true, pages: false, bareReferences: false },
  UnlistedAgent: { files: 'Text', threads: true, pages: false, bareReferences: false },
  GitHub: { files: 'Text', threads: false, pages: false, bareReferences: true },
  Proposal: { files: 'Text', threads: false, pages: false, bareReferences: false },
}

const isWebUrl = (url: string) => /^https?:$/u.test(URL.parse(url)?.protocol ?? '')

const staysText = (link: Markdown.Link, origin: Origin) => {
  const reference = linkReference(link)

  return reference !== undefined && needsRemote(reference) && !origins[origin].bareReferences
}

const gitHubSource = (link: Markdown.Link) => {
  const reference = linkReference(link)

  if (reference !== undefined) {
    return { _tag: 'Reference' as const, reference }
  }

  return isGitHubUrl(link.url) ? { _tag: 'Url' as const, url: link.url } : undefined
}

const linkView = <M>(
  thread: ThreadId,
  scope: string,
  origin: Origin,
  pick: PickThread<M> | undefined,
): Views<M>['Link'] => {
  let occurrence = 0

  return (h, link, content) => {
    const key = `${scope}-link-${occurrence++}`

    if (staysText(link, origin)) {
      return h.span.children(content)
    }

    const title = Option.getOrUndefined(link.title)
    const source = gitHubSource(link)

    if (source !== undefined) {
      return gitHubLink(h, key, { thread, title, text: plainText(link.content), source }, content)
    }

    const linked = origins[origin].threads ? threadLinkTarget(link.url) : undefined

    if (linked !== undefined) {
      return threadChip(h, key, linked, pick, content)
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

const inlineMedia = /\.(?:a?png|jpe?g|gif|webp|avif|bmp|ico|mp4|webm|mov|m4v)$/iu

type Parsed = ReturnType<typeof assistantMarkdown>

const imageView = <M>(
  thread: ThreadId,
  scope: string,
  streaming: boolean,
  parsed: Parsed,
  origin: Origin,
  pick: PickThread<M> | undefined,
): Views<M>['Image'] => {
  const { files, threads } = origins[origin]
  const inline = (files === 'Inline' || files === 'Deferred') && !streaming
  let occurrence = 0

  return (h, { url, alt, title }) => {
    const label = parsed.restore(alt || url)

    const linked = threads ? threadLinkTarget(url) : undefined

    if (linked !== undefined) {
      return threadChip(h, `${scope}-image-${occurrence++}`, linked, pick, label)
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
            image: inline && inlineMedia.test(target.path),
            deferred: files === 'Deferred',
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
  slot: number | string,
  streaming: boolean,
  parsed: Parsed,
  origin: Origin,
  pick: PickThread<M> | undefined,
): Partial<Views<M>> => ({
  Link: linkView<M>(thread, scope, origin, pick),
  Image: imageView<M>(thread, scope, streaming, parsed, origin, pick),
  Text: formulaView<M>(scope, parsed),
  CodeBlock: (h, { language, value }, occurrence) => {
    const block = `${slot}:${occurrence}`
    const key = `code-${scope}-${occurrence}`
    const name = Option.getOrNull(language)
    const code = parsed.restore(value)

    if (origin === 'Proposal') {
      return proposalText(h, key, code)
    }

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

const figureIslands = <M>(
  scope: string,
  streaming: boolean,
  { figures }: Parsed,
  pages: boolean,
  answered: ((text: string) => M) | undefined,
): Markdown.Islands<M, HttpClient.HttpClient> => ({
  Figure: (h, { index }, content) => {
    const figure = figures[Number(index)]

    return (
      figure &&
      figureView(h, `${scope}-figure-${index}`, figure, content, { streaming, pages, answered })
    )
  },
})

const parsedMarkdown = (text: string, streaming: boolean, origin: Origin) => {
  if (origin === 'GitHub') {
    return plainMarkdown(text)
  }

  return streaming ? parseStreamingMarkdown(text) : assistantMarkdown(text)
}

const markdownView = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  scope: string,
  text: string,
  slot: number | string,
  origin: Origin,
  pick?: PickThread<M>,
  answered?: (text: string) => M,
) => {
  const streaming = scope === 'streaming'
  const parsed = parsedMarkdown(text, streaming, origin)

  return h.div.class('markdown').children(
    Markdown.viewBlocks(h, parsed.document, {
      views: views(thread, `${thread}-${scope}`, slot, streaming, parsed, origin, pick),
      islands: figureIslands<M>(
        `${thread}-${scope}`,
        streaming,
        parsed,
        origins[origin].pages,
        answered,
      ),
    }),
  )
}

export const messageMarkdown = <M>(
  h: Html.H<M>,
  thread: ThreadId,
  scope: string,
  text: string,
  slot: number | string,
  origin: Origin = 'Thread',
  pick?: PickThread<M>,
  answered?: (text: string) => M,
) =>
  scope === 'streaming'
    ? h.div.children(h.lazy(markdownView<M>, thread, scope, text, slot, origin, pick))
    : markdownView(h, thread, scope, text, slot, origin, pick, answered)
