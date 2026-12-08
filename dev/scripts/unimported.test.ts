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

test('reports an export when its importer takes that name from another module', () => {
  const files = [
    { path: 'packages/library/src/price.ts', text: 'export const total = 1\n' },
    {
      path: 'packages/library/src/tax.ts',
      text: 'export const total = 2\n\nexport const rate = 3\n',
    },
    {
      path: 'packages/library/src/receipt.ts',
      text: "import { total } from './price.ts'\nimport { rate } from './tax.ts'\n",
    },
  ]

  expect(names({ files, packages: [library] })).toEqual([
    'Export packages/library/src/tax.ts total',
  ])
})

test('reports a forwarded export that no file imports from the forwarding module', () => {
  const files = [
    { path: 'packages/library/src/error.ts', text: 'export const failed = 1\n' },
    {
      path: 'packages/library/src/auth.ts',
      text: "export { failed } from './error.ts'\n\nexport const auth = 2\n",
    },
    {
      path: 'packages/library/src/main.ts',
      text: "import { auth } from './auth.ts'\nimport { failed } from './error.ts'\n",
    },
  ]

  expect(names({ files, packages: [library] })).toEqual([
    'Export packages/library/src/auth.ts failed',
  ])
})

test('reports an export list entry that only a test uses', () => {
  const test = {
    path: 'packages/library/src/price.test.ts',
    text: "import { rounded, total } from './price.ts'\n",
  }

  const text =
    'const total = () => 1\n\nconst rounded = () => total()\n\nexport { rounded, total }\n'

  expect(
    names({ files: [{ path: 'packages/library/src/price.ts', text }, test], packages: [library] }),
  ).toEqual(['TestOnlyExport packages/library/src/price.ts rounded'])
})

test('reports an entrypoint that shares its target with an imported entrypoint', () => {
  const manifest = {
    name: '@fixture/library',
    exports: { './price': './src/price.ts', './cost': './src/price.ts' },
  }

  const files = [
    { path: 'packages/library/src/price.ts', text: 'export const total = 1\n' },
    { path: 'apps/shop/src/main.ts', text: "import { total } from '@fixture/library/price'\n" },
  ]

  expect(names({ files, packages: [{ directory: 'packages/library', manifest }] })).toEqual([
    'Entrypoint packages/library/package.json ./cost',
  ])
})

test('reports a dependency that production code names only in a string', () => {
  const manifest = {
    name: '@fixture/library',
    dependencies: { effect: '1.0.0', '@fixture/runtime': '1.0.0' },
  }

  const files = [
    {
      path: 'packages/library/src/price.ts',
      text: "const label = 'effect'\n\nconst binary = import.meta.resolve('@fixture/runtime/price.wasm')\n",
    },
  ]

  expect(names({ files, packages: [{ directory: 'packages/library', manifest }] })).toEqual([
    'Dependency packages/library/package.json effect',
  ])
})
