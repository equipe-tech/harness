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
          'Use an Effect platform service in Effect code when available, otherwise use a Bun or web-standard API. Use node:* only when neither covers the operation.',
      },
    ],
  },
]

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
      rules: { 'no-restricted-imports': runtimeImports() },
    },
    {
      files: [
        'packages/tools/src/patch-files/{patch-commit,patch-entry,patch-plan}.ts',
        'packages/tools/src/read.ts',
      ],
      rules: {
        'no-restricted-imports': runtimeImports('!node:fs', '!node:fs/promises', '!node:buffer'),
      },
    },
    {
      files: ['packages/agent-loop/src/tool-output.ts'],
      rules: { 'no-restricted-imports': runtimeImports('!node:fs/promises') },
    },
    {
      files: ['packages/provider-codex/src/credential-lock.ts'],
      rules: { 'no-restricted-imports': runtimeImports('!node:fs') },
    },
    {
      files: [...testFiles, '{apps,packages}/**/fixtures/**'],
      rules: { 'no-restricted-imports': 'off' },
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
