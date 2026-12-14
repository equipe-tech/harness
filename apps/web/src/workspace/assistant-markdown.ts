import { MarkdownParser } from 'effect/ui/html'

import { boundedMemo } from './bounded-memo.ts'
import { withReferenceLinks } from './message-links.ts'
import { mathParts } from './message-math.ts'

type Formula = Exclude<ReturnType<typeof mathParts>[number], string>

const literal =
  /^[ >\t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ >\t]*\1[`~]*[\t ]*$|(?![\s\S]))|^(?: {4}|\t)[^\n]*|(?<!`)(`+)(?!`)[^\n]*?(?<!`)\2(?!`)|\]\([\t ]*(?:<[^>\n]*>|(?:[^()\n]|\([^()\n]*\))*)\)|https?:\/\/[^\s<>`]+/gimu

const fileDestination = /^(\]\(\s*<?)file:\/\/(?:localhost)?(?=\/(?!\/))/iu

const fileWithLine = /^(\]\(\s*<?)(?=[\w.-]+\.[a-z0-9]+:\d+(?::\d+)?[>)])/iu

const localDestination = (value: string) => {
  const target = value.replace(fileDestination, '$1').replace(fileWithLine, '$1./')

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

  const prose = (chunk: string) =>
    mathParts(chunk)
      .map((part) => {
        if (typeof part === 'string') {
          return part
        }

        const key = `\uE000${prefix}:${formulas.size}\uE001`

        formulas.set(key, part)

        return key
      })
      .join('')

  let source = ''
  let offset = 0

  for (const match of text.matchAll(literal)) {
    source += prose(text.slice(offset, match.index))

    source += localDestination(match[0])

    offset = match.index + match[0].length
  }

  return source + prose(text.slice(offset))
}

const formulaTokens = /(\uE000\d+:\d+\uE001)/gu

export const assistantMarkdown = boundedMemo(400_000, (text) => {
  const formulas = new Map<string, Formula>()
  const source = prepare(text, formulas)
  const { document } = MarkdownParser.parseMarkdownLenient(source, { islands: {} })

  const parts = (value: string) =>
    value.split(formulaTokens).map((part) => formulas.get(part) ?? part)

  const restore = (value: string) =>
    formulas.size === 0
      ? value
      : value.replaceAll(formulaTokens, (key) => formulas.get(key)?.source ?? key)

  return { document: withReferenceLinks(document), parts, restore }
})
