import { MarkdownParser } from 'effect/ui/html'
import type { Markdown } from 'effect/ui/html'

import { boundedMemo } from './bounded-memo.ts'
import { figureIslands, withFigures } from './figures.ts'
import { withReferenceLinks } from './message-links.ts'
import { mathParts } from './message-math.ts'
import { threadDestination } from './thread-reference-links.ts'

type Formula = Exclude<ReturnType<typeof mathParts>[number], string>

const fileDestination = /^(\]\(\s*<?)file:\/\/(?:localhost)?(?=\/(?!\/))/iu

const fileWithLine = /^(\]\(\s*<?)(?=[\w.-]+\.[a-z0-9]+:\d+(?::\d+)?[>)])/iu

const localDestination = (value: string) => {
  const target = threadDestination(value)
    .replace(fileDestination, '$1')
    .replace(fileWithLine, '$1./')

  if (!/^\]\((?:\/|\.{1,2}\/)/u.test(target) || /\s["'(]/u.test(target)) {
    return target
  }

  return target.replaceAll(' ', '%20')
}

const prepare = (text: string, formulas: Map<string, Formula>) => {
  if (!/[$\\]|\]\(/u.test(text)) {
    return text
  }

  let prefix = 0

  while (text.includes(`\uE000${prefix}:`)) {
    prefix += 1
  }

  return mathParts(text, localDestination)
    .map((part) => {
      if (typeof part === 'string') {
        return part
      }

      const key = `\uE000${prefix}:${formulas.size}\uE001`

      formulas.set(key, part)

      return key
    })
    .join('')
}

const formulaTokens = /(\uE000\d+:\d+\uE001)/gu

const parseMarkdown = (text: string, islands: Markdown.IslandDefinitions) => {
  const formulas = new Map<string, Formula>()
  const source = prepare(text, formulas)
  const { document } = MarkdownParser.parseMarkdownLenient(source, { islands })

  const parts = (value: string) =>
    value.split(formulaTokens).map((part) => formulas.get(part) ?? part)

  const restore = (value: string) =>
    value.replaceAll(formulaTokens, (key) => formulas.get(key)?.source ?? key)

  const drawn = withFigures(document, restore)

  return {
    document: withReferenceLinks(drawn.document),
    figures: drawn.figures,
    parts,
    restore,
  }
}

const figureNames = Object.keys(figureIslands)

const opensFigure = (line: string) => {
  const [, name = '', rest = ''] = /^:{3,}(\w*)(.*)$/u.exec(line) ?? []

  return figureNames.some((figure) => (rest === '' ? figure.startsWith(name) : figure === name))
}

const withoutOpenDirective = (text: string) => {
  const start = text.lastIndexOf('\n') + 1
  const line = text.slice(start)

  return /^:{1,2}$/u.test(line) || (line.startsWith(':::') && opensFigure(line))
    ? text.slice(0, start)
    : text
}

export const parseStreamingMarkdown = (text: string) =>
  parseMarkdown(withoutOpenDirective(text), figureIslands)

export const readMarkdown = (text: string) => parseMarkdown(text, figureIslands)

export const assistantMarkdown = boundedMemo(400_000, readMarkdown)

export const plainMarkdown = boundedMemo(400_000, (text) => parseMarkdown(text, {}))
