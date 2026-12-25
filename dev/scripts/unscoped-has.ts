import { resolve } from 'node:path'

import { selectors } from './duplicate-declarations.ts'
import { readSourceFiles } from './source-files.ts'
import type { SourceFile } from './source-files.ts'

const splitOutsideGroups = (text: string, separator: RegExp) => {
  const parts = ['']
  let depth = 0

  for (const character of text) {
    if (depth === 0 && separator.test(character)) {
      parts.push('')

      continue
    }

    depth += /[([]/u.test(character) ? 1 : /[)\]]/u.test(character) ? -1 : 0

    parts.push(`${parts.pop() ?? ''}${character}`)
  }

  return parts.flatMap((part) => part.trim() || [])
}

const namesElement = (compound: string): boolean =>
  splitOutsideGroups(compound.replaceAll(/(?<=[^:]):/gu, ' :'), /\s/u).some((part) => {
    const choices = /^:(?:is|where)\((?<list>.*)\)$/u.exec(part)?.groups?.['list']

    return choices === undefined
      ? /^[\w.#[&]/u.test(part)
      : splitOutsideGroups(choices, /,/u).every((choice) => namesElement(styled(choice)))
  })

const styled = (selector: string) => splitOutsideGroups(selector, /[\s>+~]/u).at(-1) ?? ''

export const unscopedHas = (files: ReadonlyArray<SourceFile>) =>
  files.flatMap(({ path, text }) =>
    selectors(text).flatMap((selector) => {
      const rules = selector.split(/\s*\{\s*/u).filter((rule) => rule && !rule.startsWith('@'))
      const parents = rules.slice(0, -1)

      return splitOutsideGroups(rules.at(-1) ?? '', /,/u)
        .filter((choice) => !namesElement(styled(choice)))
        .map((choice) => ({ path, selector: [...parents, choice].join(' { ') }))
        .filter((finding) => finding.selector.includes(':has('))
    }),
  )

if (import.meta.main) {
  const findings = unscopedHas(
    await readSourceFiles(resolve(import.meta.dirname, '../..'), ['apps/*/src/**/*.css']),
  )

  for (const { path, selector } of findings) {
    console.log(
      `${path}: ${selector}\n  Add a class to the element that this rule styles, such as ".page:has(> .facts)" for ":has(> .facts)", or "> :where(.tab)" for "> *". Without one, the browser can restyle the whole app when any element is added.`,
    )
  }

  process.exit(findings.length === 0 ? 0 : 1)
}
