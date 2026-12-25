import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { cp, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { withTemporaryFiles } from './run-tests.ts'

const repository = resolve(import.meta.dirname, '../..')

const recordedTest = `
import { appendFileSync } from 'node:fs'
import { expect, test } from 'bun:test'

const marker = 'Bun.WebView'

test(marker, () => {
  appendFileSync('runs.log', 'run\\n')

  expect(process.env.FAIL).toBeUndefined()
})
`

type RunnerOutcome = {
  readonly exitCode: number
  readonly runs: number
  readonly reported: boolean
}

let checkout: string

let outcomes: Readonly<
  Record<
    'first' | 'cached' | 'shard' | 'afterShard' | 'withExtra' | 'extraFailure' | 'afterFailure',
    RunnerOutcome
  >
>

const runRunner = async (
  args: ReadonlyArray<string>,
  env: Readonly<Record<string, string>> = {},
): Promise<RunnerOutcome> => {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !name.startsWith('GIT_') &&
        !['CI', 'HARNESS_FRESH_CHECKS', 'SELECT_BASE_SHA'].includes(name),
    ),
  )

  const child = Bun.spawn([process.execPath, 'scripts/ci/run-tests.ts', ...args], {
    cwd: checkout,
    env: { ...inherited, HOME: checkout, ...env },
    stdout: 'ignore',
    stderr: 'ignore',
  })

  const exitCode = await child.exited

  return {
    exitCode,
    runs: (await Bun.file(join(checkout, 'runs.log')).text()).split('\n').length - 1,
    reported: existsSync(join(checkout, 'test-results/browser-1/report.xml')),
  }
}

beforeAll(async () => {
  checkout = await mkdtemp(join(tmpdir(), 'harness-run-tests-'))

  await Promise.all([
    cp(import.meta.dirname, join(checkout, 'scripts/ci'), {
      recursive: true,
      filter: (path) => !path.endsWith('.test.ts'),
    }),
    cp(
      join(repository, 'dev/scripts/workspace-packages.ts'),
      join(checkout, 'dev/scripts/workspace-packages.ts'),
    ),
    Bun.write(join(checkout, 'scripts/ci/test-durations.json'), '{}\n'),
    Bun.write(join(checkout, '.gitignore'), '.cache\nLibrary\nnode_modules\ntest-results\n*.log\n'),
    Bun.write(join(checkout, 'apps/web/package.json'), '{ "name": "@harness/web" }\n'),
    Bun.write(join(checkout, 'apps/web/src/recorded.test.ts'), recordedTest),
    ...['database-worker.ts', 'cell-worker.ts'].map((name) =>
      Bun.write(join(checkout, 'packages/agent-loop/src', name), 'export {}\n'),
    ),
  ])

  await symlink(join(repository, 'node_modules'), join(checkout, 'node_modules'))

  expect(await Bun.spawn(['git', 'init', '--quiet'], { cwd: checkout }).exited).toBe(0)

  const first = await runRunner(['browser'])

  const cached = await runRunner(['browser'])

  const shard = await runRunner(['browser', '1', '1'])

  const afterShard = await runRunner(['browser'])

  await Bun.write(join(checkout, 'extra_spec.ts'), "import 'bun:test'\n")

  const withExtra = await runRunner(['browser'])

  const extraFailure = await runRunner([], { FAIL: '1' })

  const afterFailure = await runRunner(['browser'])

  outcomes = { first, cached, shard, afterShard, withExtra, extraFailure, afterFailure }
})

afterAll(() => rm(checkout, { recursive: true, force: true }))

test('a suite reuses its pass and clears the old report, but an explicit shard always runs', () => {
  expect(outcomes.first).toEqual({ exitCode: 0, runs: 1, reported: true })

  expect(outcomes.cached).toEqual({ exitCode: 0, runs: 1, reported: false })

  expect(outcomes.shard).toEqual({ exitCode: 0, runs: 2, reported: true })

  expect(outcomes.afterShard).toEqual({ exitCode: 0, runs: 2, reported: false })
})

test('a failed full run that Bun discovers drops the recorded passes', () => {
  expect(outcomes.withExtra).toMatchObject({ exitCode: 0, runs: 3 })

  expect(outcomes.extraFailure).toMatchObject({ exitCode: 1, runs: 4 })

  expect(outcomes.afterFailure).toMatchObject({ exitCode: 0, runs: 5 })
})

test('a failed run removes the files that it left in its temporary directory', async () => {
  let directory = ''

  const failed = withTemporaryFiles(async ({ TMPDIR }) => {
    directory = TMPDIR

    await Bun.write(join(TMPDIR, 'profile', 'left.txt'), 'left')

    throw new Error('The run failed.')
  })

  expect(await failed.catch(String)).toBe('Error: The run failed.')

  expect(directory).not.toBe('')

  expect(existsSync(directory)).toBe(false)
})
