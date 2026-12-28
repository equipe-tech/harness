import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { cp, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Schema } from 'effect'

import { withTemporaryFiles } from './run-tests.ts'

const repository = resolve(import.meta.dirname, '../..')
const decodeMetrics = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))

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
  readonly metrics: ReadonlyArray<unknown>
}

let checkout: string

let outcomes: Readonly<
  Record<
    | 'first'
    | 'cached'
    | 'shard'
    | 'afterShard'
    | 'withExtra'
    | 'extraFailure'
    | 'afterFailure'
    | 'partial'
    | 'emptyShard'
    | 'invalidShard'
    | 'empty'
    | 'direct'
    | 'ci',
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
        ![
          'CI',
          'HARNESS_FRESH_CHECKS',
          'SELECT_BASE_SHA',
          'VALIDATION_SAMPLE_DIR',
          'VALIDATION_IPC',
        ].includes(name),
    ),
  )

  const child = Bun.spawn([process.execPath, 'scripts/ci/run-tests.ts', ...args], {
    cwd: checkout,
    env: { ...inherited, HOME: checkout, ...env },
    stdout: 'ignore',
    stderr: 'pipe',
  })

  const [exitCode, stderr] = await Promise.all([child.exited, child.stderr.text()])

  const lines = stderr.split('\n').filter((line) => line.startsWith('test-run '))

  return {
    exitCode,
    runs: (await Bun.file(join(checkout, 'runs.log')).text()).split('\n').length - 1,
    reported: existsSync(join(checkout, 'test-results/browser-1/report.xml')),
    metrics: lines.map((line) => decodeMetrics(line.slice('test-run '.length))),
  }
}

beforeAll(async () => {
  checkout = await mkdtemp(join(tmpdir(), 'harness-run-tests-'))

  await cp(import.meta.dirname, join(checkout, 'scripts/ci'), {
    recursive: true,
    filter: (path) => !path.endsWith('.test.ts'),
  })

  await Promise.all([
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

  const emptyShard = await runRunner(['browser', '2', '2'])

  const invalidShard = await runRunner(['browser', '2', '1'])

  await Bun.write(join(checkout, 'extra_spec.ts'), "import 'bun:test'\n")

  const withExtra = await runRunner(['browser'])

  const extraFailure = await runRunner([], { FAIL: '1' })

  const afterFailure = await runRunner(['browser'])

  await Bun.write(join(checkout, 'apps/web/src/second.test.ts'), recordedTest)

  const partial = await runRunner(['browser'])

  const empty = await runRunner(['core'])

  const direct = await runRunner(['./apps/web/src/recorded.test.ts'])

  const ci = await runRunner(['browser'], { CI: 'true' })

  outcomes = {
    first,
    cached,
    shard,
    afterShard,
    emptyShard,
    invalidShard,
    withExtra,
    extraFailure,
    afterFailure,
    partial,
    empty,
    direct,
    ci,
  }
})

afterAll(() => rm(checkout, { recursive: true, force: true }))

test('a suite reuses its pass and clears the old report, but an explicit shard always runs', () => {
  expect(outcomes.first).toMatchObject({ exitCode: 0, runs: 1, reported: true })

  expect(outcomes.cached).toMatchObject({ exitCode: 0, runs: 1, reported: false })

  expect(outcomes.shard).toMatchObject({ exitCode: 0, runs: 2, reported: true })

  expect(outcomes.afterShard).toMatchObject({ exitCode: 0, runs: 2, reported: false })
})

test('a local report separates a missing pass, a complete hit and an empty selection', () => {
  expect(outcomes.first.metrics).toEqual([
    {
      source: 'standalone',
      kind: 'test',
      suite: 'browser',
      outcome: 'passed',
      totalMs: expect.any(Number),
      residualMs: expect.any(Number),
      reuse: 'checked',
      selected: 1,
      reused: 0,
      pending: 1,
      misses: { absent: 1, stale: 0, unknown: 0 },
      slot: 'none',
      waitMs: 0,
      testMs: expect.any(Number),
      exit: 0,
    },
  ])

  expect(outcomes.cached.metrics).toMatchObject([
    {
      reuse: 'checked',
      selected: 1,
      reused: 1,
      pending: 0,
      outcome: 'skipped',
      slot: 'none',
      waitMs: 0,
      testMs: null,
      exit: null,
    },
  ])

  expect(outcomes.empty.metrics).toMatchObject([
    {
      suite: 'core',
      reuse: 'empty',
      selected: 0,
      reused: 0,
      pending: 0,
      testMs: null,
      exit: null,
    },
  ])
})

test('bypasses report only known counts and the actual child exit outside CI', () => {
  expect(outcomes.shard.metrics).toMatchObject([
    { reuse: 'shard', selected: 1, reused: 0, pending: 1, exit: 0 },
  ])

  expect(outcomes.direct.metrics).toMatchObject([
    { reuse: 'arguments', selected: null, reused: 0, pending: null, slot: 'none', exit: 0 },
  ])

  expect(outcomes.extraFailure.metrics).toMatchObject([
    {
      reuse: 'discovery',
      outcome: 'failed',
      selected: 1,
      pending: null,
      slot: 'free',
      waitMs: 0,
      testMs: expect.any(Number),
      exit: 1,
    },
  ])

  expect(outcomes.ci.metrics).toEqual([])
})

test('a new file has no pass and does not invalidate another file', () => {
  expect(outcomes.partial).toMatchObject({
    runs: 6,
    metrics: [
      {
        selected: 2,
        reused: 1,
        pending: 1,
        misses: { absent: 1 },
      },
    ],
  })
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

test('distinguishes empty explicit shards from runner failures before spawn', () => {
  expect(outcomes.emptyShard).toMatchObject({
    exitCode: 0,
    metrics: [{ reuse: 'shard', selected: 0, outcome: 'skipped', testMs: null, exit: null }],
  })

  expect(outcomes.invalidShard).toMatchObject({
    exitCode: 1,
    metrics: [{ outcome: 'error', selected: null, testMs: null, exit: null }],
  })
})
