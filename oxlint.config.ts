import cloudflare from '@cloudflare/oxlint-config'

const testFiles = [
  '**/*.test.{ts,tsx}',
  '**/*.fixture.{ts,tsx}',
  '**/*.test-utils.{ts,tsx}',
  '{apps,packages}/*/test/**/*.{ts,tsx}',
]

const runtimeImports = (...exceptions: ReadonlyArray<string>) => [
  'error',
  {
    patterns: [
      {
        group: ['node:*', 'node:*/**', '!node:path', '!node:os', ...exceptions],
        message:
          'Use a Bun or web-standard API when it covers the operation, otherwise an Effect platform service. Use node:* only when neither covers the operation.',
      },
    ],
  },
]

const ambientReads = [
  {
    object: 'process',
    property: 'env',
    message: 'Read the environment in the entry module and pass typed values to services.',
  },
  {
    object: 'Bun',
    property: 'env',
    message: 'Read the environment in the entry module and pass typed values to services.',
  },
  {
    object: 'Date',
    property: 'now',
    message: 'Read time from the Effect Clock, or accept the instant as an argument.',
  },
]

const realClockWaits = [
  {
    object: 'Bun',
    property: 'sleep',
    message: 'Await the operation or a signal that it emits instead of a fixed delay.',
  },
  {
    object: 'Schedule',
    property: 'spaced',
    message:
      'Await a signal that the operation emits. Keep a poll of state that emits no signal in one *.test-utils.ts module.',
  },
]

const identityBoundQueries =
  'BrowseFolders|GetCheckoutFiles|GetDiffFiles|GetProjectCheckout|GetProjectNamingSettings|GetThread|GetThreadAttachment|InspectProjectTarget|ListSkills|SearchFiles'

const currentResult = {
  selector:
    `ObjectExpression:has(> Property[key.name="query"][value.name=/^(${identityBoundQueries})$/])` +
    ':not(:has(> Property[key.name="dropPrevious"]:matches([value.value=true],[value.expression.value=true])))',
  message:
    'Use dropPrevious: true for identity-bound queries. Never act on data for the previous path, scope, or thread.',
}

const liveSelection = {
  selector:
    'ObjectExpression:has(> Property[key.name="queryMany"][value.name=/^(InspectProjectTarget|ListGitHubOrganizations|ListGitHubRepositories)$/])' +
    ':not(:has(> Property[key.name="restore"]:matches([value.value=false],[value.expression.value=false])))',
  message:
    'Set restore: false when selecting an account or destination. An old snapshot cannot authorize the next action.',
}

const boundedIdleQuery = {
  selector: 'Property[key.name="idleTimeToLive"][value.value="Infinity"]',
  message:
    'Set a finite idle lifetime so offscreen queries do not keep every visited item in memory.',
}

const webQueryRules = [currentResult, liveSelection, boundedIdleQuery]

const immediateEdit = {
  selector:
    'CallExpression:matches([callee.name=/^(setTimeout|queueMicrotask|requestAnimationFrame)$/],' +
    '[callee.object.name=/^(window|globalThis)$/][callee.property.name=/^(setTimeout|queueMicrotask|requestAnimationFrame)$/],' +
    '[callee.object.name="Effect"][callee.property.name=/^(sleep|delay)$/])',
  message:
    'Deliver edits and capture the submission in event order. Schedule persistence, remote searches, and viewport work outside the input path.',
}

export default {
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: [
    ...cloudflare.ignorePatterns,
    '**/dist/**',
    'repos/**',
    '.agents/**',
    '.claude/**',
    'docs/**',
  ],
  jsPlugins: [{ name: 'landmines', specifier: '@interfere/landmines' }],
  options: {
    typeAware: true,
    denyWarnings: true,
    reportUnusedDisableDirectives: 'error',
  },
  rules: {
    complexity: ['error', { max: 10 }],
    'typescript/await-thenable': 'error',
    'landmines/colocated-tests': 'error',
    'landmines/max-file-lines': ['error', { max: 500 }],
    'landmines/no-comments': 'error',
    'landmines/no-github-scripts': 'error',
    'landmines/no-inline-hex-encoding': 'error',
    'landmines/no-self-container-query': 'error',
    'landmines/no-silent-catch': 'error',
    'landmines/package-exports': 'error',
    'landmines/padding-between-statements': 'error',
    'landmines/test-dir-only-cross-functional': 'error',
    'landmines/test-file-names': 'error',
    'typescript/consistent-type-assertions': ['error', { assertionStyle: 'never' }],
    'typescript/no-explicit-any': 'error',
  },
  overrides: [
    {
      files: ['{apps,packages}/**/*.{js,cjs,mjs,jsx,ts,cts,mts,tsx}'],
      rules: {
        'no-restricted-imports': runtimeImports(),
        'no-restricted-properties': ['error', ...ambientReads],
      },
    },
    {
      files: ['apps/desktop/src/packaged-runtime.ts'],
      rules: { 'no-restricted-imports': runtimeImports('!node:child_process') },
    },
    {
      files: ['apps/desktop/src/workspace-proxy.ts'],
      rules: {
        'no-restricted-imports': runtimeImports('!node:net', '!node:fs/promises'),
      },
    },
    {
      files: [
        'apps/desktop/src/update-install-record.ts',
        'apps/desktop/src/window-state.ts',
        'packages/thread-runtime/src/git-executable.ts',
      ],
      rules: { 'no-restricted-imports': runtimeImports('!node:fs') },
    },
    {
      files: [
        'apps/desktop/src/packaged-runtime.ts',
        'apps/server/src/git-checkout.ts',
        'packages/thread-runtime/src/git-executable.ts',
        'packages/tools/src/command-sessions.ts',
      ],
      rules: {
        'no-restricted-properties': [
          'error',
          ...ambientReads.filter(({ property }) => property !== 'env'),
        ],
      },
    },
    {
      files: ['apps/server/src/preview-workspace.ts', '{apps,packages}/*/scripts/**'],
      rules: { 'no-restricted-properties': 'off' },
    },
    {
      files: ['apps/web/src/**/*.ts'],
      rules: { 'no-restricted-syntax': ['error', ...webQueryRules] },
    },
    {
      files: [
        'apps/web/src/app-composer.ts',
        'apps/web/src/workspace/{chip-field,draft-submission}.ts',
        'apps/web/src/workspace/components/{ChipEditor,Composer,NewChat}.ts',
      ],
      rules: { 'no-restricted-syntax': ['error', ...webQueryRules, immediateEdit] },
    },
    {
      files: [
        'packages/tools/src/patch-files/{patch-commit,patch-entry}.ts',
        'packages/agent-loop/src/attachment-store.ts',
      ],
      rules: { 'no-restricted-imports': runtimeImports('!node:fs', '!node:fs/promises') },
    },
    {
      files: [
        'packages/tools/src/patch-files/patch-plan.ts',
        'apps/server/src/checkout-diff-revision.ts',
        'apps/server/src/server-vitals.ts',
        'apps/server/src/no-follow-file.ts',
      ],
      rules: { 'no-restricted-imports': runtimeImports('!node:fs/promises') },
    },
    {
      files: [...testFiles, '{apps,packages}/**/fixtures/**'],
      rules: {
        'no-restricted-imports': 'off',
        'no-restricted-properties': ['error', ...realClockWaits],
      },
    },
    {
      files: ['**/*.test-utils.{ts,tsx}'],
      rules: {
        'no-restricted-properties': [
          'error',
          ...realClockWaits.filter(({ property }) => property !== 'spaced'),
        ],
      },
    },
    {
      files: testFiles,
      rules: {
        'landmines/no-clipboard-read-text': 'error',
        'landmines/no-cold-import-in-test': 'error',
        'landmines/no-cold-start-in-test': 'error',
        'landmines/no-conditional-expect': 'error',
        'landmines/no-elapsed-time-bound': 'error',
        'landmines/no-fixed-sleep': 'error',
        'landmines/no-flake-masking': 'error',
        'landmines/no-imported-mutation': 'error',
        'landmines/no-parameter-branch': 'error',
        'landmines/no-shared-signal': 'error',
        'landmines/no-stale-render-assertion': 'error',
        'landmines/no-styling-class-assertion': 'error',
        'landmines/no-test-doubles': 'error',
        'landmines/no-unsignaled-poll': 'error',
        'landmines/strict-msw': 'error',
      },
    },
    {
      files: ['scripts/**/*.ts', 'dev/**/*.ts'],
      rules: {
        complexity: ['error', { max: 32 }],
        'no-console': 'off',
      },
    },
  ],
}
