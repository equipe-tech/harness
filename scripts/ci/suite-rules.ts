export type Suite = 'core' | 'browser'

export const allSuites: ReadonlyArray<Suite> = ['core', 'browser']

type FileRule = {
  readonly pattern: RegExp
  readonly suites: ReadonlyArray<Suite>
  readonly coreReader?: string
  readonly why: string
}

export const fileRules: ReadonlyArray<FileRule> = [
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
    pattern:
      /^scripts\/ci\/(?:budget|run-tests|select-tests|shards|suite-rules|test-passes|within)\.ts$/u,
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

export const isWorkspaceModule = (path: string) =>
  (isCodeModule(path) || isDataModule(path)) &&
  scanned.has(path.split('/')[0] ?? '') &&
  !path.includes('/node_modules/') &&
  !path.includes('/dist/')

export const suiteInputs = (suite: Suite, paths: ReadonlyArray<string>): ReadonlyArray<string> =>
  paths.filter((path) => {
    const rule = fileRules.find(({ pattern }) => pattern.test(path))

    return rule === undefined
      ? !isWorkspaceModule(path)
      : rule.suites.includes(suite) || (suite === 'core' && rule.coreReader !== undefined)
  })
