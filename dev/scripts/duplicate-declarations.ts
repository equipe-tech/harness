import { resolve } from 'node:path'

import { isTestFile, owner, readSourceFiles } from './source-files.ts'
import type { SourceFile } from './source-files.ts'

type Duplicate = { readonly declaration: string; readonly paths: ReadonlyArray<string> }

const minimumLength = 60

const declaresFunction = (declaration: string) =>
  /^(?:async )?function /u.test(declaration) ||
  /^const [\w$]+(?:: .+?)? = Effect\.fn(?:Untraced)?\(/u.test(declaration) ||
  (/^const [\w$]+(?:: .+?)? = (?:async )?(?:<.+>)?\(/u.test(declaration) &&
    declaration.includes('=>'))

const declarations = (text: string) => {
  const lines = text.split('\n')
  const found: Array<string> = []

  for (let start = 0; start < lines.length; start++) {
    if (!/^(?:export )?(?:const|(?:async )?function) /u.test(lines[start] ?? '')) {
      continue
    }

    let end = start

    while (/^(?:$|\s|[)}\]])/u.test(lines[end + 1] ?? 'end')) {
      end++
    }

    found.push(
      lines
        .slice(start, end + 1)
        .join('\n')
        .trimEnd()
        .replace(/^export /u, ''),
    )

    start = end
  }

  return found.filter(
    (declaration) => declaration.length >= minimumLength && declaresFunction(declaration),
  )
}

export const selectors = (text: string) => {
  const context: Array<string> = []
  const found: Array<string> = []
  let pending = ''

  for (const line of text.split('\n')) {
    const head = `${pending} ${line}`.replaceAll(/\s+/gu, ' ').trim()

    if (line.endsWith('{')) {
      if (!head.startsWith('@')) {
        found.push([...context, head].join(' '))
      }

      context.push(head)
    } else if (line.trim() === '}') {
      context.pop()
    }

    pending = /(?:[;{}]|\*\/)$/u.test(line) ? '' : head
  }

  return found
}

const repeated = (entries: ReadonlyArray<readonly [key: string, Duplicate]>) => {
  const groups = new Map<string, Duplicate>()

  for (const [key, { declaration, paths }] of entries) {
    groups.set(key, { declaration, paths: [...(groups.get(key)?.paths ?? []), ...paths] })
  }

  return [...groups.values()].filter(({ paths }) => paths.length > 1)
}

export const duplicateDeclarations = (files: ReadonlyArray<SourceFile>): ReadonlyArray<Duplicate> =>
  repeated(
    files.flatMap(({ path, text }) =>
      path.endsWith('.css')
        ? selectors(text).map((selector) => [
            `${path}\n${selector}`,
            { declaration: selector, paths: [path] },
          ])
        : [...new Set(declarations(text))].map((declaration) => [
            `${owner(path)}\n${isTestFile(path)}\n${declaration}`,
            { declaration: declaration.split('\n')[0] ?? '', paths: [path] },
          ]),
    ),
  )

if (import.meta.main) {
  const findings = duplicateDeclarations(
    await readSourceFiles(resolve(import.meta.dirname, '../..'), [
      '{apps,packages}/*/{src,test,scripts}/**/*.{ts,css}',
      '{dev,scripts}/**/*.ts',
    ]),
  )

  for (const { declaration, paths } of findings) {
    console.log(
      `${paths.join(', ')}: declared more than once: ${declaration}\n  Keep one declaration in the module that owns it and import it.`,
    )
  }

  process.exit(findings.length === 0 ? 0 : 1)
}
