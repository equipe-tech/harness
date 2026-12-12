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

let missingDrop: ReturnType<typeof lint>
let dropsPrevious: ReturnType<typeof lint>

beforeAll(() => {
  missingDrop = threadQuery('')

  dropsPrevious = threadQuery(', dropPrevious: true as const')
})

test('requires GetThread to drop the previous thread result', () => {
  expect(missingDrop).toMatchObject({
    exitCode: 1,
    report: { diagnostics: [{ code: 'eslint(no-restricted-syntax)', severity: 'error' }] },
  })

  expect(dropsPrevious).toMatchObject({
    exitCode: 0,
    report: { number_of_files: 1, diagnostics: [] },
  })
})
