#!/usr/bin/env bun
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

export type Suite = 'core' | 'browser'

export const allSuites: ReadonlyArray<Suite> = ['core', 'browser']

type FileRule = {
  readonly pattern: RegExp
  readonly suites: ReadonlyArray<Suite>
  readonly coreReader?: string
  readonly why: string
}

const root = resolve(import.meta.dirname, '../..')

const testGlobs = ['{apps,packages,dev,scripts}/**/*.test.{ts,tsx}']

const browserMarker =
  /\bBun\.WebView\b|browser\.test-utils\.ts|Conversation\.window\.test-utils\.ts|CodeBlock\.browser\.test-utils\.ts/u

const fileRules: ReadonlyArray<FileRule> = [
  { pattern: /^bun\.lock$/u, suites: allSuites, why: 'dependency versions' },
  { pattern: /^package\.json$/u, suites: allSuites, why: 'root dependencies and workspace config' },
  { pattern: /^bunfig\.toml$/u, suites: allSuites, why: 'root test runner configuration' },
  {
    pattern: /^tsconfig(?:\.base)?\.json$/u,
    suites: allSuites,
    why: 'base module resolution',
  },
  {
    pattern: /^\.github\/(?:actions\/setup\/|workflows\/ci\.yml$)/u,
    suites: allSuites,
    why: 'the workflow that runs the tests',
  },
  {
    pattern: /^scripts\/ci\/(?:budget|run-tests|select-tests|shards|test-passes|within)\.ts$/u,
    suites: allSuites,
    why: 'test selection and shard harness',
  },
  {
    pattern: /^scripts\/ci\/test-durations\.json$/u,
    suites: allSuites,
    why: 'shard duration weights',
  },
  {
    pattern: /^dev\/scripts\/test-(?:environment|timeout)\.ts$/u,
    suites: allSuites,
    why: 'global test preloads',
  },
  {
    pattern: /^(?:apps|packages)\/[^/]+\/(?:package|tsconfig[^/]*)\.json$/u,
    suites: allSuites,
    why: 'workspace package manifest or module resolution',
  },
  {
    pattern: /^apps\/web\/src\/.+\.css$/u,
    suites: ['browser'],
    coreReader: 'apps/server/src/web-assets.ts',
    why: 'web stylesheets used by browser tests and server assets',
  },
  {
    pattern: /^apps\/web\/(?:(?:index|locked|pair)\.html|assets\/)/u,
    suites: allSuites,
    why: 'web HTML entries and assets',
  },
  {
    pattern: /^apps\/server\/assets\//u,
    suites: ['core'],
    why: 'server static assets',
  },
  {
    pattern: /^packages\/tools\/src\/codex-patch\/fixtures\//u,
    suites: ['core'],
    why: 'patch scenario fixtures',
  },
  {
    pattern:
      /^(?:oxlint\.config\.ts|commitlint\.config\.cjs|hk\.pkl|repos\.json|scripts\/(?:verify|run-parallel)\.sh$|dev\/scripts\/code-mode-eval\.sh$)/u,
    suites: ['core'],
    why: 'repository tooling configuration',
  },
  {
    pattern: /^apps\/desktop\/assets\//u,
    suites: [],
    why: 'desktop packaging icon assets',
  },
  {
    pattern: /^(?:dev\/docs\/|docs\/)/u,
    suites: [],
    why: 'documentation',
  },
  {
    pattern: /\.md$/u,
    suites: [],
    why: 'documentation',
  },
  {
    pattern: /^(?:\.agents|\.claude)\//u,
    suites: [],
    why: 'agent metadata',
  },
  {
    pattern:
      /^\.github\/(?:ISSUE_TEMPLATE\/|labels\.yml$|pull_request_template\.md$|workflows\/(?:secret-scan|sync-labels|seed-caches|release)\.yml$)/u,
    suites: [],
    why: 'repository workflow metadata',
  },
  {
    pattern:
      /^(?:\.editorconfig|\.gitattributes|\.gitignore|\.gitleaks\.toml|\.node-version|\.oxfmtrc\.json|renovate\.json|(?:packages|apps)\/.+\/(?:LICENSE(?:\.[^/]+)?|NOTICE))$/u,
    suites: [],
    why: 'repository metadata and licenses',
  },
]

const isCodeModule = (path: string) => /\.(?:[cm]?[jt]sx?)$/u.test(path)

const isDataModule = (path: string) =>
  /\.json$/u.test(path) && (path.startsWith('apps/') || path.startsWith('packages/'))

const scanned = new Set(['apps', 'packages', 'scripts', 'dev'])

const isWorkspaceModule = (path: string) =>
  (isCodeModule(path) || isDataModule(path)) &&
  scanned.has(path.split('/')[0] ?? '') &&
  !path.includes('/node_modules/') &&
  !path.includes('/dist/')

const isBrowserTest = (path: string) =>
  path.startsWith('apps/web/') && browserMarker.test(readFileSync(join(root, path), 'utf8'))

const allTestFiles = () =>
  [...new Set(testGlobs.flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: root })]))]
    .filter((path) => !path.includes('/node_modules/') && !path.includes('/dist/'))
    .toSorted()

const suiteFiles = (suite: Suite): ReadonlyArray<string> =>
  allTestFiles().filter((path) =>
    suite === 'browser' ? isBrowserTest(path) : !isBrowserTest(path),
  )

const transpilers = {
  ts: new Bun.Transpiler({ loader: 'ts' }),
  tsx: new Bun.Transpiler({ loader: 'tsx' }),
}

const relativeModuleLiteral = /['"`](\.{1,2}\/[^'"`\s]+\.(?:[cm]?[jt]sx?|json))['"`]/gu

const workspaceModuleLiteral =
  /['"`]((?:apps|packages|scripts|dev)\/[^'"`\s]+\.(?:[cm]?[jt]sx?|json))['"`]/gu

const siblingModuleLiteral = /['"`]([^'"`\s/]+\.[cm]?[jt]sx?)['"`]/gu

const isWorkspaceSpecifier = (specifier: string) =>
  specifier === '.' ||
  specifier === '..' ||
  specifier.startsWith('./') ||
  specifier.startsWith('../') ||
  specifier.startsWith('#') ||
  specifier.startsWith('@harness/')

type PackageExports = {
  readonly directory: string
  readonly name: string
  readonly exports: Readonly<Record<string, string>>
  readonly imports: Readonly<Record<string, string>>
}

const isStringRecord = (value: unknown): value is Record<string, string> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.values(value).every((entry) => typeof entry === 'string')

const loadWorkspacePackages = (): ReadonlyArray<PackageExports> => {
  const packages: Array<PackageExports> = []

  for (const manifestPath of new Bun.Glob('{apps,packages}/*/package.json').scanSync({
    cwd: root,
  })) {
    const raw: unknown = JSON.parse(readFileSync(join(root, manifestPath), 'utf8'))

    if (
      typeof raw !== 'object' ||
      raw === null ||
      !('name' in raw) ||
      typeof raw.name !== 'string'
    ) {
      continue
    }

    const exportsMap = 'exports' in raw && isStringRecord(raw.exports) ? raw.exports : {}
    const importsMap = 'imports' in raw && isStringRecord(raw.imports) ? raw.imports : {}

    packages.push({
      directory: dirname(manifestPath),
      name: raw.name,
      exports: exportsMap,
      imports: importsMap,
    })
  }

  return packages
}

const workspacePackages = loadWorkspacePackages()

const matchPattern = (entries: Readonly<Record<string, string>>, key: string) => {
  for (const [from, to] of Object.entries(entries)) {
    const [prefix, suffix] = from.split('*')

    if (
      suffix === undefined ? from === key : key.startsWith(prefix ?? '') && key.endsWith(suffix)
    ) {
      return to.replace('*', key.slice((prefix ?? '').length, key.length - (suffix ?? '').length))
    }
  }

  return undefined
}

const resolveFilePath = (candidate: string): string | undefined => {
  const extensions = ['', '.ts', '.tsx', '.js', '.jsx', '.json', '/index.ts', '/index.tsx']

  for (const extension of extensions) {
    const full = join(root, `${candidate}${extension}`)

    if (existsSync(full) && !statSync(full).isDirectory()) {
      return relative(root, full)
    }
  }

  return undefined
}

const resolveFrom = (specifier: string, from: string): string | undefined => {
  if (!isWorkspaceSpecifier(specifier)) {
    return undefined
  }

  if (specifier.startsWith('.')) {
    return resolveFilePath(join(dirname(from), specifier))
  }

  if (specifier.startsWith('#')) {
    const home = workspacePackages.find(({ directory }) => from.startsWith(`${directory}/`))
    const target = home ? matchPattern(home.imports, specifier) : undefined

    return home && target ? resolveFilePath(join(home.directory, target)) : undefined
  }

  const home = workspacePackages.find(
    ({ name }) => specifier === name || specifier.startsWith(`${name}/`),
  )

  const subpath = home
    ? specifier === home.name
      ? '.'
      : `.${specifier.slice(home.name.length)}`
    : undefined

  const target = home && subpath ? matchPattern(home.exports, subpath) : undefined

  return home && target ? resolveFilePath(join(home.directory, target)) : undefined
}

const explicitDependencies = new Map<string, ReadonlyArray<string>>([
  ['apps/server/src/web-assets.ts', ['apps/web/src/main.ts', 'apps/web/src/dither-worker.ts']],
])

const dependencyCache = new Map<string, ReadonlyArray<string>>()

const scanDependencies = (path: string): ReadonlyArray<string> => {
  if (path.endsWith('.json')) {
    return []
  }

  const source = readFileSync(join(root, path), 'utf8').replace(/^#!.*\n/u, '\n')
  const transpiler = path.endsWith('x') ? transpilers.tsx : transpilers.ts
  const imports = transpiler.scanImports(source).map((entry) => entry.path)

  const literals = [...source.matchAll(relativeModuleLiteral)].flatMap((match) =>
    match[1] === undefined ? [] : [match[1]],
  )

  const rooted = [...source.matchAll(workspaceModuleLiteral)].map(([, target = '']) => target)

  const siblings = [...source.matchAll(siblingModuleLiteral)].map(([, name = '']) =>
    join(dirname(path), name),
  )

  const named = [...rooted, ...siblings].filter(
    (target) =>
      isWorkspaceModule(target) && !/\.test\.tsx?$/u.test(target) && existsSync(join(root, target)),
  )

  return [
    ...[...imports, ...literals].flatMap((specifier) => {
      const target = resolveFrom(specifier, path)

      return target !== undefined && isWorkspaceModule(target) ? [target] : []
    }),
    ...named,
    ...(explicitDependencies.get(path) ?? []),
  ]
}

const dependenciesOf = (path: string): ReadonlyArray<string> => {
  const cached = dependencyCache.get(path)

  if (cached !== undefined) {
    return cached
  }

  const dependencies = scanDependencies(path)

  dependencyCache.set(path, dependencies)

  return dependencies
}

export const reachableFrom = (entries: ReadonlyArray<string>) => {
  const seen = new Set<string>()
  const pending = [...entries]

  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (
      seen.has(next) ||
      !existsSync(join(root, next)) ||
      statSync(join(root, next)).isDirectory()
    ) {
      continue
    }

    seen.add(next)

    pending.push(...dependenciesOf(next))
  }

  return seen
}

export const suiteInputs = (suite: Suite, paths: ReadonlyArray<string>): ReadonlyArray<string> =>
  paths.filter((path) => {
    const rule = fileRules.find(({ pattern }) => pattern.test(path))

    return rule === undefined
      ? !isWorkspaceModule(path)
      : rule.suites.includes(suite) || (suite === 'core' && rule.coreReader !== undefined)
  })

type Selection = {
  readonly mode: 'all' | 'selected'
  readonly reason: string
  readonly files: ReadonlyArray<string>
}

export const selectTests = (
  suite: Suite,
  changed: ReadonlyArray<string> | undefined,
): Selection => {
  const files = suiteFiles(suite)

  if (changed === undefined) {
    return { mode: 'all', reason: 'this event runs the full suite', files }
  }

  const suiteTriggers: Array<string> = []
  const unknown: Array<string> = []
  const moduleChanges: Array<string> = []
  const ignored: Array<string> = []

  for (const path of changed) {
    const rule = fileRules.find((candidate) => candidate.pattern.test(path))

    if (rule !== undefined) {
      if (rule.suites.includes(suite)) {
        suiteTriggers.push(`${path} (${rule.why})`)
      } else if (suite === 'core' && rule.coreReader !== undefined) {
        moduleChanges.push(rule.coreReader)
      } else {
        ignored.push(path)
      }

      continue
    }

    if (isWorkspaceModule(path)) {
      moduleChanges.push(path)

      continue
    }

    unknown.push(path)
  }

  if (suiteTriggers.length > 0) {
    return { mode: 'all', reason: `${suite} inputs changed: ${suiteTriggers.join(', ')}`, files }
  }

  if (unknown.length > 0) {
    return {
      mode: 'all',
      reason: `files outside the import graph changed: ${unknown.join(', ')}`,
      files,
    }
  }

  if (moduleChanges.length === 0) {
    return {
      mode: 'selected',
      reason: `${String(ignored.length)} non-${suite} file(s) changed`,
      files: [],
    }
  }

  const deletedModules = moduleChanges.filter((path) => !existsSync(join(root, path)))

  if (deletedModules.length > 0) {
    return {
      mode: 'all',
      reason: `deleted module(s) may still be imported: ${deletedModules.join(', ')}`,
      files,
    }
  }

  const dependents = new Map<string, Array<string>>()

  for (const module of reachableFrom(files)) {
    for (const dependency of dependenciesOf(module)) {
      dependents.set(dependency, [...(dependents.get(dependency) ?? []), module])
    }
  }

  const affected = new Set<string>()
  const pending = [...moduleChanges]

  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (affected.has(next)) {
      continue
    }

    affected.add(next)

    pending.push(...(dependents.get(next) ?? []))
  }

  const reason =
    ignored.length > 0
      ? `${String(moduleChanges.length)} changed module(s), ${String(ignored.length)} non-${suite} file(s) ignored`
      : `${String(moduleChanges.length)} changed module(s)`

  return {
    mode: 'selected',
    reason,
    files: files.filter((file) => affected.has(file)),
  }
}

export const changedSince = (base: string): ReadonlyArray<string> => {
  const result = Bun.spawnSync(
    ['git', 'diff', '--name-only', '--no-renames', '-z', `${base}...HEAD`],
    { cwd: root },
  )

  if (result.exitCode !== 0) {
    throw new Error(`git diff failed: ${result.stderr.toString()}`)
  }

  return result.stdout
    .toString()
    .split('\0')
    .filter((line) => line !== '')
}

if (import.meta.main) {
  const suite = process.argv[2]

  if (suite !== 'core' && suite !== 'browser') {
    throw new Error('Usage: select-tests.ts <core|browser> [output]')
  }

  const base = process.env.SELECT_BASE_SHA

  const selection = selectTests(
    suite,
    base === undefined || base === '' ? undefined : changedSince(base),
  )

  const output = process.argv[3]

  if (output !== undefined) {
    await Bun.write(output, `${selection.files.join('\n')}\n`)
  }

  console.log(
    `${suite}: ${selection.mode} - ${String(selection.files.length)} file(s) - ${selection.reason}`,
  )
}
