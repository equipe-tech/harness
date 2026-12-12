import { beforeAll, expect, test } from 'bun:test'
import { resolve } from 'node:path'

const lint = (path: string, source: string) => {
  const { exitCode, stdout } = Bun.spawnSync(
    [process.execPath, 'lint', '--stdin', '--stdin-filename', path, '--format=json'],
    { cwd: resolve(import.meta.dir, '../..'), stdin: Buffer.from(source) },
  )

  const report: unknown = JSON.parse(stdout.toString())

  return { exitCode, report }
}

const threadQuery = (options: string) =>
  lint(
    'apps/web/src/app-queries.ts',
    `const GetThread = 'thread'\n\nexport const thread = { query: GetThread${options} }`,
  )

const targetQuery = (restore: boolean) =>
  lint(
    'apps/web/src/projects/components/CloneRepositoryDialog.ts',
    `const InspectProjectTarget = 'target'\n\nexport const target = { queryMany: InspectProjectTarget, restore: ${restore} as const }`,
  )

const microtask = 'queueMicrotask(() => {})'

const runLint = () => ({
  missingDrop: threadQuery(''),
  dropsPrevious: threadQuery(', dropPrevious: true as const'),
  restoresTarget: targetQuery(true),
  freshTarget: targetQuery(false),
  editor: lint('apps/web/src/workspace/components/ChipEditor.ts', microtask),
  history: lint('apps/web/src/workspace/components/HistoryWindow.ts', microtask),
})

let results: ReturnType<typeof runLint>

beforeAll(() => {
  results = runLint()
})

const restricted = {
  exitCode: 1,
  report: { diagnostics: [{ code: 'eslint(no-restricted-syntax)', severity: 'error' }] },
}

const allowed = { exitCode: 0, report: { number_of_files: 1, diagnostics: [] } }

test('requires GetThread to drop the previous thread result', () => {
  expect(results.missingDrop).toMatchObject(restricted)

  expect(results.dropsPrevious).toMatchObject(allowed)
})

test('rejects restoring a previous project destination inspection', () => {
  expect(results.restoresTarget).toMatchObject(restricted)

  expect(results.freshTarget).toMatchObject(allowed)
})

test('rejects microtasks in ChipEditor but allows them in HistoryWindow', () => {
  expect(results.editor).toMatchObject(restricted)

  expect(results.history).toMatchObject(allowed)
})
