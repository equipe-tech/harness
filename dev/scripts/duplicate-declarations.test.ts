import { expect, test } from 'bun:test'

import { duplicateDeclarations } from './duplicate-declarations.ts'

const unavailable =
  "const unavailable = () =>\n  new WorkspaceError({ reason: 'Unavailable', retry: false })\n"

test('reports a function that two files of one package declare with the same text', () => {
  const files = [
    { path: 'apps/server/src/workspace.ts', text: `import { a } from './a.ts'\n\n${unavailable}` },
    { path: 'apps/server/src/thread.ts', text: `export ${unavailable}\nconst other = 1\n` },
    { path: 'apps/server/src/thread.test.ts', text: unavailable },
    { path: 'apps/cli/src/client.ts', text: unavailable },
  ]

  expect(duplicateDeclarations(files)).toEqual([
    {
      declaration: 'const unavailable = () =>',
      paths: ['apps/server/src/workspace.ts', 'apps/server/src/thread.ts'],
    },
  ])
})

test('allows a repeated object whose property is a callback', () => {
  const text =
    'const queries = { usage: { query: GetProviderUsage, args: () => ({ window: 5 }) } }\n'

  const files = [
    { path: 'apps/web/src/settings/UsagePage.ts', text },
    { path: 'apps/web/src/settings/ProvidersPage.ts', text },
  ]

  expect(duplicateDeclarations(files)).toEqual([])
})

test('allows repeated constants and functions that differ in their text', () => {
  const files = [
    {
      path: 'apps/server/src/workspace.ts',
      text: "const sidebar = HtmlLocator.role('complementary', { name: 'Workspace sidebar' })\n\nconst label = (name: string) =>\n  `Workspace ${name} is ready for the next request`\n",
    },
    {
      path: 'apps/server/src/thread.ts',
      text: "const sidebar = HtmlLocator.role('complementary', { name: 'Workspace sidebar' })\n\nconst label = (name: string) =>\n  `Thread ${name} is ready for the next request today`\n",
    },
  ]

  expect(duplicateDeclarations(files)).toEqual([])
})

test('reports a selector that one stylesheet opens twice in the same context', () => {
  const text = [
    '.title {',
    '  flex: 1;',
    '}',
    '.row,',
    '.title {',
    '  color: red;',
    '}',
    '@media (max-width: 760px) {',
    '  .title {',
    '    flex: none;',
    '  }',
    '}',
    '.title {',
    '  margin: 0;',
    '}',
    '',
  ].join('\n')

  expect(duplicateDeclarations([{ path: 'apps/web/src/styles.css', text }])).toEqual([
    { declaration: '.title {', paths: ['apps/web/src/styles.css', 'apps/web/src/styles.css'] },
  ])
})

test('allows one nested selector under two parent selectors', () => {
  const text = [
    '.card {',
    '  .title {',
    '    flex: 1;',
    '  }',
    '}',
    '.dialog {',
    '  .title {',
    '    flex: none;',
    '  }',
    '}',
    '',
  ].join('\n')

  expect(duplicateDeclarations([{ path: 'apps/web/src/styles.css', text }])).toEqual([])
})

test('compares a selector that the formatter wraps with all of its lines', () => {
  const text = [
    '.thread:has(> .row-actions)',
    '  > .title {',
    '  flex: 1;',
    '}',
    '.project:has(> .row-actions)',
    '  > .title {',
    '  flex: none;',
    '}',
    '.thread:has(> .row-actions)',
    '  > .title {',
    '  margin: 0;',
    '}',
    '',
  ].join('\n')

  expect(duplicateDeclarations([{ path: 'apps/web/src/styles.css', text }])).toEqual([
    {
      declaration: '.thread:has(> .row-actions) > .title {',
      paths: ['apps/web/src/styles.css', 'apps/web/src/styles.css'],
    },
  ])
})

test('compares a wrapped nested selector without the declaration before it', () => {
  const path = 'apps/web/src/styles.css'

  const text = [
    '.panel {',
    '  color: red;',
    '  .thread:has(> .row-actions)',
    '    > .title {',
    '    flex: 1;',
    '  }',
    '  .thread:has(> .row-actions)',
    '    > .title {',
    '    margin: 0;',
    '  }',
    '}',
    '',
  ].join('\n')

  expect(duplicateDeclarations([{ path, text }])).toEqual([
    { declaration: '.panel { .thread:has(> .row-actions) > .title {', paths: [path, path] },
  ])
})

test('reports an async function declaration that two files of one package repeat', () => {
  const text =
    'export async function readManifest(path: string) {\n  return Bun.file(path).json()\n}\n'

  const files = [
    { path: 'packages/tools/src/read.ts', text },
    { path: 'packages/tools/src/search.ts', text: text.replace('export ', '') },
  ]

  expect(duplicateDeclarations(files)).toEqual([
    {
      declaration: 'async function readManifest(path: string) {',
      paths: ['packages/tools/src/read.ts', 'packages/tools/src/search.ts'],
    },
  ])
})
