import type { HighlighterCore, ThemedToken } from 'shiki/core'
import { createHighlighterCoreSync } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import css from 'shiki/langs/css.mjs'
import diff from 'shiki/langs/diff.mjs'
import go from 'shiki/langs/go.mjs'
import json from 'shiki/langs/json.mjs'
import python from 'shiki/langs/python.mjs'
import rust from 'shiki/langs/rust.mjs'
import shellscript from 'shiki/langs/shellscript.mjs'
import sql from 'shiki/langs/sql.mjs'
import toml from 'shiki/langs/toml.mjs'
import tsx from 'shiki/langs/tsx.mjs'
import typescript from 'shiki/langs/typescript.mjs'
import yaml from 'shiki/langs/yaml.mjs'
import githubDark from 'shiki/themes/github-dark.mjs'

import { boundedMemo } from './bounded-memo.ts'

type CodeToken = { readonly text: string; readonly syntax: string | undefined }

const theme = 'github-dark'

const tokenizeMaxLineLength = 1000

const languageAliases = new Map<string, string>([
  ['js', 'typescript'],
  ['javascript', 'typescript'],
  ['mjs', 'typescript'],
  ['cjs', 'typescript'],
  ['jsx', 'tsx'],
  ['jsonc', 'json'],
  ['json5', 'json'],
  ['console', 'shellscript'],
  ['terminal', 'shellscript'],
  ['patch', 'diff'],
])

const syntaxColors = new Map<string, string>([
  ['#6a737d', 'syntax-comment'],
  ['#79b8ff', 'syntax-constant'],
  ['#b392f0', 'syntax-entity'],
  ['#85e89d', 'syntax-tag'],
  ['#f97583', 'syntax-keyword'],
  ['#9ecbff', 'syntax-string'],
  ['#ffab70', 'syntax-variable'],
  ['#fdaeb7', 'syntax-invalid'],
  ['#dbedff', 'syntax-regexp'],
  ['#d1d5da', 'syntax-bracket'],
])

const fontStyles = [
  [1, 'syntax-italic'],
  [2, 'syntax-bold'],
  [4, 'syntax-underline'],
  [8, 'syntax-strike'],
] as const

let highlighter: HighlighterCore | undefined

const loadHighlighter = () => {
  highlighter ??= createHighlighterCoreSync({
    themes: [githubDark],
    langs: [css, diff, go, json, python, rust, shellscript, sql, toml, tsx, typescript, yaml],
    engine: createJavaScriptRegexEngine(),
  })

  return highlighter
}

const tokenSyntax = ({ color, fontStyle = 0 }: ThemedToken) => {
  const classes = [
    color === undefined ? undefined : syntaxColors.get(color.toLowerCase()),
    ...fontStyles.map(([bit, name]) => ((fontStyle & bit) === 0 ? undefined : name)),
  ].filter((name) => name !== undefined)

  return classes.length === 0 ? undefined : classes.join(' ')
}

const plainLines = (code: string): ReadonlyArray<ReadonlyArray<CodeToken>> =>
  code.split('\n').map((text) => (text === '' ? [] : [{ text, syntax: undefined }]))

const loadedLanguage = (language: string) => {
  const name = language.toLowerCase()
  const resolved = languageAliases.get(name) ?? name
  const loaded = loadHighlighter()

  return loaded.getLoadedLanguages().includes(resolved) ? resolved : undefined
}

const separator = '\u0000'

const tokenizeChunk = (
  language: string | undefined,
  code: string,
  tokenizeTimeLimit: number,
): ReadonlyArray<ReadonlyArray<CodeToken>> => {
  const lang = language === undefined || language === '' ? undefined : loadedLanguage(language)

  if (lang === undefined) {
    return plainLines(code)
  }

  try {
    return loadHighlighter()
      .codeToTokensBase(code, { lang, theme, tokenizeMaxLineLength, tokenizeTimeLimit })
      .map((line) => line.map((token) => ({ text: token.content, syntax: tokenSyntax(token) })))
  } catch {
    return plainLines(code)
  }
}

const highlighted = boundedMemo(200_000, (key) => {
  const split = key.indexOf(separator)

  return tokenizeChunk(key.slice(0, split), key.slice(split + 1), 0)
})

const streamingTokenizeLimitMs = 12

export const highlightCode = (
  language: string | undefined,
  code: string,
  streaming = false,
): ReadonlyArray<ReadonlyArray<CodeToken>> =>
  streaming
    ? tokenizeChunk(language, code, streamingTokenizeLimitMs)
    : highlighted(`${language ?? ''}${separator}${code}`)

export const highlightOnce = (language: string, code: string) => tokenizeChunk(language, code, 0)
