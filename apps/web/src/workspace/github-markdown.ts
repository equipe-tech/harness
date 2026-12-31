import type { Markdown } from 'effect/ui/html'

import { plainMarkdown } from './assistant-markdown.ts'
import { boundedMemo } from './bounded-memo.ts'

export type GitHubSegment =
  | { readonly _tag: 'Markdown'; readonly text: string }
  | {
      readonly _tag: 'Details'
      readonly summary: string
      readonly open: boolean
      readonly segments: ReadonlyArray<GitHubSegment>
    }

const memoBudget = 400_000

const tableCellLimit = 5000

const fencedCode =
  /^[ \t>]*(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?)??(?:\n[ \t>]*\1[`~]*[ \t]*$|(?![\s\S]))/gmu

const inlineCode = /(?<!`)(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\1(?!`)/gu

const codeToken = /\uE010(\d+)\uE011/gu

const codeTag = /<(code|kbd|tt)>([^<\n]*)<\/\1>/giu

const heldCode = (text: string) => {
  const held: Array<string> = []

  const hold = (code: string) => {
    held.push(code)

    return `\uE010${held.length - 1}\uE011`
  }

  const prose = text
    .replaceAll(/\r\n?/gu, '\n')
    .replaceAll(/[\uE010-\uE012]/gu, '')
    .replaceAll(fencedCode, hold)
    .replaceAll(inlineCode, hold)
    .replaceAll(codeTag, (_, _tag: string, code: string) =>
      code.trim() === '' ? code : hold(`\`${code}\``),
    )
    .replaceAll(/\\[\\<]/gu, hold)

  const restore = (value: string) =>
    value.replaceAll(codeToken, (_, index: string) => held[Number(index)] ?? '')

  return { prose, restore }
}

type Held = ReturnType<typeof heldCode>

const attribute = (tag: string, name: string) =>
  new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'iu')
    .exec(tag)
    ?.slice(1)
    .find((value) => value !== undefined)

const alertLine = /^([ \t>]*>[ \t]*)\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/gimu

const layoutTags =
  /<\/?(?:p|div|center|span|sub|sup|small|ins|u|picture|source|tbody|thead|tfoot|ul|ol|dl|dd|dt)(?:\s[^<>]*)?\/?>/giu

const imageMarkdown = (tag: string) => {
  const source = attribute(tag, 'src')

  return source === undefined ? '' : `![${attribute(tag, 'alt') ?? 'Image'}](${source})`
}

const linkMarkdown = (tag: string, label: string) => {
  const href = attribute(tag, 'href')

  return href === undefined ? label : `[${label}](${href})`
}

const alertHeading = (quote: string, kind: string) =>
  `${quote}**${kind.charAt(0).toUpperCase()}${kind.slice(1).toLowerCase()}**\n${quote.trimEnd()}`

const inlineMarkdown = (text: string) =>
  text
    .replaceAll(/<!--[\s\S]*?(?:-->|(?![\s\S]))/gu, '')
    .replaceAll(alertLine, (_, quote: string, kind: string) => alertHeading(quote, kind))
    .replaceAll(/<\/?(?:strong|b)>/giu, '**')
    .replaceAll(/<\/?(?:em|i)>/giu, '*')
    .replaceAll(/<\/?(?:del|s|strike)>/giu, '~~')
    .replaceAll(/<img\b[^<>]*>/giu, imageMarkdown)
    .replaceAll(/(<a\b[^<>]*>)([\s\S]*?)<\/a>/giu, (_, tag: string, label: string) =>
      linkMarkdown(tag, label),
    )
    .replaceAll(
      /(?<![ \t])[ \t]*<h([1-6])(?:\s[^<>]*)?>([\s\S]*?)<\/h\1>/giu,
      (_, level: string, title: string) =>
        `\n\n${'#'.repeat(Number(level))} ${title.trim().replaceAll(/\s+/gu, ' ')}\n\n`,
    )

const lineBreak = /(?<![ \t])[ \t]*<br\s*\/?>[ \t]*/giu

const cellMarkdown = (cell: string, { restore }: Held) =>
  restore(
    cell
      .replaceAll(lineBreak, '\uE012')
      .replaceAll(layoutTags, ' ')
      .replaceAll(/\s+/gu, ' ')
      .trim(),
  )
    .replaceAll(/(?<!\\)\|/gu, String.raw`\|`)
    .replaceAll('\uE012', '&#10;')

const tableLine = (cells: ReadonlyArray<string>) => `| ${cells.join(' | ')} |`

const tableRows = (table: string) =>
  [...table.matchAll(/<tr\b[^<>]*>([\s\S]*?)(?=<\/tr>|<tr\b|(?![\s\S]))/giu)].map(
    ([, row = '']) => ({
      heading: /<th\b/iu.test(row),
      cells: [...row.matchAll(/<t[dh]\b[^<>]*>([\s\S]*?)(?=<\/t[dh]>|<t[dh]\b|(?![\s\S]))/giu)].map(
        ([, cell = '']) => cell,
      ),
    }),
  )

const tableMarkdown = (table: string, held: Held) => {
  const rows = tableRows(table)

  if (rows.some(({ cells }) => cells.some((cell) => held.restore(cell).includes('```')))) {
    return rows.flatMap(({ cells }) => cells.map((cell) => cell.trim())).join('\n\n')
  }

  const width = Math.max(1, ...rows.map(({ cells }) => cells.length))

  if (width * rows.length > tableCellLimit) {
    return rows
      .map(({ cells }) => cells.map((cell) => cellMarkdown(cell, held)).join(' · '))
      .join('\n\n')
  }

  const empty = Array.from({ length: width }, () => '')

  const lines = rows.map(({ cells }) =>
    tableLine(empty.map((_, index) => cellMarkdown(cells[index] ?? '', held))),
  )

  const headings = rows[0]?.heading === true ? lines.splice(0, 1) : [tableLine(empty)]

  return [...headings, tableLine(empty.map(() => '---')), ...lines].join('\n')
}

const blockMarkdown = (text: string, held: Held) =>
  text
    .replaceAll(
      /(?<![ \t])[ \t]*<table\b[^<>]*>([\s\S]*?)<\/table>|<\/?(?:table|tr|t[dh])(?:\s[^<>]*)?>(?:\s+(?!\s|<table\b))?/giu,
      (_, table?: string) =>
        table === undefined ? '\n\n' : `\n\n${tableMarkdown(table, held)}\n\n`,
    )
    .replaceAll(/(?<![ \t])[ \t]*<li(?:\s[^<>]*)?>\s*/giu, '\n- ')
    .replaceAll(/<\/li>/giu, '')
    .replaceAll(/<\/p>/giu, '\n\n')
    .replaceAll(/(?<![ \t])[ \t]*<hr\s*\/?>/giu, '\n\n---\n\n')
    .replaceAll(layoutTags, '')
    .replaceAll(lineBreak, '  \n')

function inlineText(content: ReadonlyArray<Markdown.Inline>): string {
  return content
    .map((inline) => {
      switch (inline._tag) {
        case 'Text':
        case 'InlineCode':
          return inline.value
        case 'Image':
          return inline.alt
        case 'HardBreak':
          return ' '
        default:
          return 'content' in inline ? inlineText(inline.content) : ''
      }
    })
    .join('')
    .replaceAll(/\s+/gu, ' ')
}

function blockText(block: Markdown.Block): string {
  switch (block._tag) {
    case 'Paragraph':
    case 'Heading':
      return inlineText(block.content).trim()
    case 'List':
      return firstText(block.items[0].blocks)
    case 'Blockquote':
      return block.blocks.map(blockText).filter(Boolean).join(' ')
    case 'Table':
      return [block.headerRow, ...block.bodyRows]
        .flatMap(({ cells }) => cells.map(({ content }) => inlineText(content).trim()))
        .filter(Boolean)
        .join(' ')
    default:
      return ''
  }
}

function firstText(blocks: ReadonlyArray<Markdown.Block>) {
  return blocks.map(blockText).find((text) => text !== '') ?? ''
}

const firstCodeLine = (blocks: ReadonlyArray<Markdown.Block>) =>
  blocks
    .flatMap((block) => (block._tag === 'CodeBlock' ? block.value.split('\n') : []))
    .find((line) => line.trim() !== '')
    ?.trim() ?? ''

export const markdownPreview = (text: string) => {
  const {
    document: { blocks },
    restore,
  } = plainMarkdown(text)

  const prose = blocks.filter(({ _tag }) => _tag !== 'Blockquote')

  return restore(firstText(prose) || firstText(blocks) || firstCodeLine(blocks))
}

type OpenDetails = {
  readonly summary: string
  readonly open: boolean
  readonly segments: Array<GitHubSegment>
}

const proseSegments = (prose: string, held: Held): ReadonlyArray<GitHubSegment> => {
  const text = held.restore(
    blockMarkdown(prose, held)
      .replace(/^(?:[ \t]*\n)+/u, '')
      .trimEnd(),
  )

  return text.trim() === '' ? [] : [{ _tag: 'Markdown', text }]
}

const summaryPattern = /^\s*<summary\b[^<>]*>([\s\S]*?)<\/summary>/iu

const openedDetails = (tag: string, content: string, held: Held): OpenDetails => {
  const [matched = '', summary = ''] = summaryPattern.exec(content) ?? []

  return {
    summary: markdownPreview(held.restore(blockMarkdown(summary, held))) || 'Details',
    open: /\sopen\b/iu.test(tag),
    segments: [...proseSegments(content.slice(matched.length), held)],
  }
}

const segmentsOf = (text: string): ReadonlyArray<GitHubSegment> => {
  const held = heldCode(text)

  const [lead = '', ...parts] = inlineMarkdown(held.prose).split(
    /(<details\b[^<>]*>|<\/details>)/iu,
  )

  const root: OpenDetails = { summary: '', open: true, segments: [...proseSegments(lead, held)] }
  const stack = [root]

  const append = (...segments: ReadonlyArray<GitHubSegment>) => {
    stack.at(-1)?.segments.push(...segments)
  }

  const close = () => {
    const closed = stack.length > 1 ? stack.pop() : undefined

    if (closed !== undefined) {
      append({ _tag: 'Details', ...closed })
    }
  }

  for (let index = 0; index < parts.length; index += 2) {
    const tag = parts[index] ?? ''
    const content = parts[index + 1] ?? ''

    if (tag.startsWith('</')) {
      close()

      append(...proseSegments(content, held))
    } else {
      stack.push(openedDetails(tag, content, held))
    }
  }

  while (stack.length > 1) {
    close()
  }

  return root.segments
}

export const githubMarkdown = boundedMemo(memoBudget, segmentsOf)

export const githubPreview = boundedMemo(
  memoBudget,
  (text) =>
    githubMarkdown(text)
      .map((segment) =>
        segment._tag === 'Markdown' ? markdownPreview(segment.text) : segment.summary,
      )
      .find((preview) => preview !== '') ?? '',
)
