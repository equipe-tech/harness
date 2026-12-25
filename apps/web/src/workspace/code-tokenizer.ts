import type { HighlighterCore } from 'shiki/core'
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

import { codeRun, coloredLineLimit } from './code-colors.ts'

const theme = 'github-dark'

let highlighter: HighlighterCore | undefined

const loadHighlighter = () => {
  highlighter ??= createHighlighterCoreSync({
    themes: [githubDark],
    langs: [css, diff, go, json, python, rust, shellscript, sql, toml, tsx, typescript, yaml],
    engine: createJavaScriptRegexEngine(),
  })

  return highlighter
}

export const codeRuns = (lang: string, source: string) => {
  try {
    return Uint32Array.from(
      loadHighlighter()
        .codeToTokensBase(source, {
          lang,
          theme,
          tokenizeMaxLineLength: coloredLineLimit,
          tokenizeTimeLimit: 0,
        })
        .flat(),
      ({ content, color, fontStyle }) => codeRun(content.length, color, fontStyle),
    )
  } catch {
    return Uint32Array.from(source.split('\n').filter(Boolean), (line) =>
      codeRun(line.length, undefined),
    )
  }
}
