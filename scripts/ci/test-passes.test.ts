import { afterAll, beforeAll, expect, test } from 'bun:test'
import {
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Schema } from 'effect'

const repository = resolve(import.meta.dirname, '../..')

const alpha = 'packages/demo/src/alpha.test.ts'
const beta = 'packages/demo/src/beta.test.ts'
const gamma = 'packages/demo/src/gamma.test.ts'

const driver = `
import { readFile, writeFile } from 'node:fs/promises'

import { runUnpassedTests } from './test-passes.ts'
import { TestRun } from './test-run.ts'

let ran: ReadonlyArray<string> = []
const metrics = new TestRun('core')

const exitCode = await runUnpassedTests(
  [{ suite: 'core', files: ['${alpha}', '${beta}', '${gamma}'] }],
  metrics,
  async (files) => {
    ran = files

    const created = process.env.CREATED_DURING_RUN

    if (created !== undefined) {
      await writeFile(created, 'export const optional = 1\\n')
    }

    const swapped = process.argv[3]

    if (swapped !== undefined) {
      const original = await readFile(swapped)

      await writeFile(swapped, '')

      await writeFile(swapped, original)
    }

    return Number(process.argv[2])
  },
)

await Bun.write('ran.log', JSON.stringify({ exitCode, ran, selection: metrics.selection }))
`

const inherited = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !name.startsWith('GIT_') && name !== 'CI' && name !== 'HARNESS_FRESH_CHECKS',
  ),
)

const Outcome = Schema.Struct({
  exitCode: Schema.Finite,
  ran: Schema.Array(Schema.String),
  selection: Schema.Unknown,
})

const decodeOutcome = Schema.decodeUnknownSync(Schema.fromJsonString(Outcome))

let directory: string

type Step =
  | 'failed'
  | 'passed'
  | 'repeated'
  | 'inCi'
  | 'fresh'
  | 'gitVariable'
  | 'importEdited'
  | 'stylesheetEdited'
  | 'configEdited'
  | 'importCreated'
  | 'afterImportCreated'
  | 'swapped'
  | 'afterSwap'
  | 'freshFailure'
  | 'afterFreshFailure'
  | 'firstWorker'
  | 'sameWorker'
  | 'changedWorker'
  | 'recentPass'
  | 'expiredPass'
  | 'futurePass'
  | 'unreadableInput'
  | 'unrecorded'
  | 'redirected'
  | 'withoutGit'

let outcomes: Readonly<Record<Step, typeof Outcome.Type>>

let keptUnrelatedFile: boolean
let redirectedFiles: ReadonlyArray<string>

const runTests = async (
  testExitCode: number,
  env: Readonly<Record<string, string>> = {},
  swapped: ReadonlyArray<string> = [],
) => {
  const child = Bun.spawn(
    [process.execPath, 'scripts/ci/test-passes-driver.ts', String(testExitCode), ...swapped],
    { cwd: directory, env: { ...inherited, ...env }, stdout: 'ignore', stderr: 'inherit' },
  )

  expect(await child.exited).toBe(0)

  return decodeOutcome(await Bun.file(join(directory, 'ran.log')).text())
}

const setRecordAge = async (hours: number) => {
  const records = join(directory, '.cache/test-passes')
  const passedAt = new Date(Date.now() - hours * 60 * 60 * 1000)

  for (const name of await readdir(records)) {
    await utimes(join(records, name), passedAt, passedAt)
  }
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'harness-test-passes-'))

  await Promise.all([
    Bun.write(join(directory, 'scripts/ci/test-passes-driver.ts'), driver),
    Bun.write(join(directory, '.gitignore'), '.cache\nnode_modules\n*.log\noptional.ts\n'),
    Bun.write(join(directory, 'bunfig.toml'), '[test]\n'),
    Bun.write(join(directory, 'package.json'), '{ "name": "fixture" }\n'),
    Bun.write(
      join(directory, 'packages/demo/package.json'),
      '{ "name": "@harness/demo", "version": "0.0.0" }\n',
    ),
    mkdir(join(directory, 'dev/scripts'), { recursive: true }),
    Bun.write(join(directory, 'apps/web/src/base.css'), '.a {}\n'),
    Bun.write(join(directory, 'packages/demo/src/value.ts'), 'export const value = 1\n'),
    Bun.write(join(directory, alpha), "import './value.ts'\nimport './optional.ts'\n"),
    Bun.write(join(directory, beta), "import '../../../apps/server/src/web-assets.ts'\n"),
    ...[
      'apps/server/src/web-assets.ts',
      'apps/web/src/main.ts',
      'apps/web/src/dither-worker.ts',
      'apps/web/src/highlight-worker.ts',
    ].map((path) => Bun.write(join(directory, path), 'export {}\n')),
    Bun.write(join(directory, gamma), "import '../../../scripts/ci/select-tests.ts'\n"),
  ])

  await Promise.all([
    ...[
      'scripts/ci/test-passes.ts',
      'scripts/ci/test-run.ts',
      'scripts/ci/validation-sample.ts',
      'scripts/ci/installed-packages.ts',
      'scripts/ci/select-tests.ts',
      'dev/scripts/workspace-packages.ts',
    ].map((path) => copyFile(join(repository, path), join(directory, path))),
    symlink(join(repository, 'node_modules'), join(directory, 'node_modules')),
  ])

  const git = (args: ReadonlyArray<string>) =>
    Bun.spawn(['git', ...args], { cwd: directory, env: inherited }).exited

  expect(await git(['init', '--quiet'])).toBe(0)

  expect(await git(['add', '--all'])).toBe(0)

  const failed = await runTests(1)

  const passed = await runTests(0)

  const repeated = await runTests(0, { BUN_INTERNAL_SCRIPTS_OF_COMMANDS: 'run:1:/' })

  const inCi = await runTests(0, { CI: 'true' })

  const fresh = await runTests(0, { HARNESS_FRESH_CHECKS: '1' })

  const gitVariable = await runTests(0, { GIT_CEILING_DIRECTORIES: '/' })

  await appendFile(join(directory, 'packages/demo/src/value.ts'), 'export const other = 2\n')

  const importEdited = await runTests(0)

  await appendFile(join(directory, 'apps/web/src/base.css'), '.b {}\n')

  const stylesheetEdited = await runTests(0)

  await appendFile(join(directory, 'bunfig.toml'), 'smol = true\n')

  const configEdited = await runTests(0)

  await appendFile(join(directory, 'packages/demo/src/value.ts'), 'export const third = 3\n')

  const swapped = await runTests(0, {}, ['packages/demo/src/value.ts'])

  const afterSwap = await runTests(0)

  const optional = join(directory, 'packages/demo/src/optional.ts')

  await appendFile(join(directory, 'packages/demo/src/value.ts'), 'export const fourth = 4\n')

  const importCreated = await runTests(0, { CREATED_DURING_RUN: optional })

  await rm(optional)

  const afterImportCreated = await runTests(0)

  const keepsake = join(directory, '.cache/test-passes/keepsake')

  await writeFile(keepsake, 'mine')

  const freshFailure = await runTests(1, { HARNESS_FRESH_CHECKS: '1' })

  const afterFreshFailure = await runTests(0)

  const firstWorker = await runTests(0, { HARNESS_TEST_CELL_WORKER: 'file:///first.js' })

  const sameWorker = await runTests(0, { HARNESS_TEST_CELL_WORKER: 'file:///first.js' })

  const changedWorker = await runTests(0, { HARNESS_TEST_CELL_WORKER: 'file:///second.js' })

  await setRecordAge(23)

  const recentPass = await runTests(0)

  await setRecordAge(25)

  const expiredPass = await runTests(0)

  keptUnrelatedFile = await Bun.file(keepsake).exists()

  await setRecordAge(-0.01)

  const futurePass = await runTests(0)

  await rm(join(directory, 'bunfig.toml'))

  await mkdir(join(directory, 'bunfig.toml'))

  const unreadableInput = await runTests(0)

  await rm(join(directory, '.cache'), { recursive: true })

  await writeFile(join(directory, '.cache'), '')

  const unrecorded = await runTests(0)

  await Promise.all(
    ['.cache', 'bunfig.toml'].map((name) => rm(join(directory, name), { recursive: true })),
  )

  const elsewhere = join(directory, 'elsewhere.log')

  await mkdir(elsewhere)

  await mkdir(join(directory, '.cache'))

  await symlink(elsewhere, join(directory, '.cache/test-passes'))

  const redirected = await runTests(0)

  redirectedFiles = await readdir(elsewhere)

  await rm(join(directory, '.git'), { recursive: true })

  const withoutGit = await runTests(7)

  outcomes = {
    failed,
    passed,
    repeated,
    inCi,
    fresh,
    gitVariable,
    importEdited,
    stylesheetEdited,
    configEdited,
    swapped,
    afterSwap,
    freshFailure,
    afterFreshFailure,
    firstWorker,
    sameWorker,
    changedWorker,
    recentPass,
    expiredPass,
    futurePass,
    unreadableInput,
    unrecorded,
    redirected,
    withoutGit,
    importCreated,
    afterImportCreated,
  }
})

afterAll(() => rm(directory, { recursive: true, force: true }))

test('skips a passing test file until its inputs change, even during the run', () => {
  expect(outcomes).toMatchObject({
    passed: { exitCode: 0, ran: [alpha, beta, gamma] },
    repeated: { exitCode: 0, ran: [] },
    gitVariable: { exitCode: 0, ran: [alpha, beta, gamma] },
    firstWorker: { exitCode: 0, ran: [alpha, beta, gamma] },
    sameWorker: { exitCode: 0, ran: [] },
    changedWorker: { exitCode: 0, ran: [alpha, beta, gamma] },
    importEdited: { exitCode: 0, ran: [alpha, gamma] },
    stylesheetEdited: { exitCode: 0, ran: [beta, gamma] },
    configEdited: { exitCode: 0, ran: [alpha, beta, gamma] },
    swapped: { exitCode: 0, ran: [alpha, gamma] },
    afterSwap: { exitCode: 0, ran: [alpha, gamma] },
    importCreated: { exitCode: 0, ran: [alpha, gamma] },
    afterImportCreated: { exitCode: 0, ran: [alpha] },
  })
})

test('runs every file after a failed run, in CI, and for fresh checks', () => {
  expect(outcomes).toMatchObject({
    failed: { exitCode: 1, ran: [alpha, beta, gamma] },
    inCi: { exitCode: 0, ran: [alpha, beta, gamma] },
    fresh: { exitCode: 0, ran: [alpha, beta, gamma] },
    freshFailure: { exitCode: 1, ran: [alpha, beta, gamma] },
    afterFreshFailure: { exitCode: 0, ran: [alpha, beta, gamma] },
  })
})

test('distinguishes missing records, stale passes and bypasses without counting completed files', () => {
  expect(outcomes.failed.selection).toEqual({
    reuse: 'checked',
    selected: 3,
    reused: 0,
    pending: 3,
    misses: { absent: 3, stale: 0, unknown: 0 },
  })

  expect(outcomes.importEdited.selection).toEqual({
    reuse: 'checked',
    selected: 3,
    reused: 1,
    pending: 2,
    misses: { absent: 2, stale: 0, unknown: 0 },
  })

  expect(outcomes.expiredPass.selection).toMatchObject({ misses: { stale: 3 } })

  expect(outcomes.futurePass.selection).toMatchObject({ misses: { stale: 3 } })

  expect(outcomes.unrecorded.selection).toMatchObject({ misses: { unknown: 3 } })

  expect(outcomes.afterFreshFailure.selection).toMatchObject({ misses: { absent: 3 } })

  expect(outcomes.fresh.selection).toEqual({ reuse: 'fresh', selected: 3, reused: 0, pending: 3 })

  expect(outcomes.inCi.selection).toEqual({ reuse: 'ci', selected: 3, reused: 0, pending: 3 })

  expect(outcomes.withoutGit.selection).toEqual({
    reuse: 'unavailable',
    selected: 3,
    reused: 0,
    pending: 3,
  })
})

test('runs every file when a pass is too old, is in the future, or cannot be read or saved', () => {
  expect(outcomes).toMatchObject({
    recentPass: { exitCode: 0, ran: [] },
    expiredPass: { exitCode: 0, ran: [alpha, beta, gamma] },
    futurePass: { exitCode: 0, ran: [alpha, beta, gamma] },
    unreadableInput: { exitCode: 0, ran: [alpha, beta, gamma] },
    unrecorded: { exitCode: 0, ran: [alpha, beta, gamma] },
    withoutGit: { exitCode: 7, ran: [alpha, beta, gamma] },
  })
})

test('changes only its own records inside the checkout', () => {
  expect(keptUnrelatedFile).toBe(true)

  expect(outcomes.redirected).toMatchObject({ exitCode: 0, ran: [alpha, beta, gamma] })

  expect(redirectedFiles).toEqual([])
})
