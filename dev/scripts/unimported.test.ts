import { expect, test } from 'bun:test'

import { unimported } from './unimported.ts'
import type { Workspace } from './unimported.ts'

const library = { directory: 'packages/library', manifest: { name: '@fixture/library' } }

const names = (workspace: Workspace) =>
  unimported(workspace).map(({ rule, path, name }) => `${rule} ${path} ${name}`)

test('reports an export until another file imports it by name', () => {
  const source = {
    path: 'packages/library/src/price.ts',
    text: 'export const total = 1\n\nexport const tax = 2\n',
  }

  const bystander = { path: 'packages/library/src/label.ts', text: 'const total = 3\n' }

  const importer = {
    path: 'packages/library/src/receipt.ts',
    text: "import { total } from './price.ts'\n",
  }

  expect(names({ files: [source, bystander], packages: [library] })).toEqual([
    'Export packages/library/src/price.ts total',
    'Export packages/library/src/price.ts tax',
  ])

  expect(names({ files: [source, bystander, importer], packages: [library] })).toEqual([
    'Export packages/library/src/price.ts tax',
  ])
})

test('reports an export that only a test uses and its own module never calls', () => {
  const test = {
    path: 'packages/library/src/price.test.ts',
    text: "import { rounded, total } from './price.ts'\n",
  }

  const text = 'export const total = () => 1\n\nexport const rounded = () => total()\n'

  expect(
    names({ files: [{ path: 'packages/library/src/price.ts', text }, test], packages: [library] }),
  ).toEqual(['TestOnlyExport packages/library/src/price.ts rounded'])
})

test('reports a package entrypoint that only its own package imports', () => {
  const manifest = {
    name: '@fixture/library',
    exports: { './price': './src/price.ts', './label': './src/label.ts' },
  }

  const files = [
    { path: 'packages/library/src/price.ts', text: 'export const total = 1\n' },
    {
      path: 'packages/library/src/label.ts',
      text: "import { total } from './price.ts'\n\nexport const label = total\n",
    },
    { path: 'apps/shop/src/main.ts', text: "import { label } from '@fixture/library/label'\n" },
  ]

  expect(names({ files, packages: [{ directory: 'packages/library', manifest }] })).toEqual([
    'Entrypoint packages/library/package.json ./price',
  ])
})

test('reports a dependency that only tests and scripts import', () => {
  const manifest = {
    name: '@fixture/library',
    dependencies: { effect: '1.0.0', '@fixture/runtime': '1.0.0' },
    devDependencies: { '@fixture/unused': '1.0.0' },
  }

  const files = [
    { path: 'packages/library/src/price.ts', text: "import { Effect } from 'effect'\n" },
    {
      path: 'packages/library/src/price.test.ts',
      text: "import { Runtime } from '@fixture/runtime'\n",
    },
    {
      path: 'packages/library/scripts/probe.ts',
      text: "import { Runtime } from '@fixture/runtime/bun'\n",
    },
  ]

  expect(names({ files, packages: [{ directory: 'packages/library', manifest }] })).toEqual([
    'Dependency packages/library/package.json @fixture/runtime',
    'Dependency packages/library/package.json @fixture/unused',
  ])
})
