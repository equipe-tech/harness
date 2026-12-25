import { afterAll, beforeAll, expect, test } from 'bun:test'
import { appendFile, copyFile, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Schema } from 'effect'

const repository = resolve(import.meta.dirname, '../..')

const alpha = 'packages/demo/src/alpha.test.ts'
const beta = 'packages/demo/src/beta.test.ts'

const driver = `
import { readFile, writeFile } from 'node:fs/promises'

import { runUnpassedTests } from './test-passes.ts'

let ran: ReadonlyArray<string> = []

const exitCode = await runUnpassedTests(
  [{ suite: 'core', files: ['${alpha}', '${beta}'] }],
  async (files) => {
    ran = files

    const swapped = process.argv[3]

    if (swapped !== undefined) {
      const original = await readFile(swapped)

      await writeFile(swapped, '')

      await writeFile(swapped, original)
    }

    return Number(process.argv[2])
  },
)

await Bun.write('ran.log', JSON.stringify({ exitCode, ran }))
`

const inherited = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !name.startsWith('GIT_') && name !== 'CI' && name !== 'HARNESS_FRESH_CHECKS',
  ),
)

const Outcome = Schema.Struct({ exitCode: Schema.Finite, ran: Schema.Array(Schema.String) })

const decodeOutcome = Schema.decodeUnknownSync(Schema.fromJsonString(Outcome))

let directory: string

type Step =
  | 'failed'
  | 'passed'
  | 'repeated'
  | 'inCi'
  | 'fresh'
  | 'importEdited'
  | 'stylesheetEdited'
  | 'configEdited'
  | 'swapped'
  | 'afterSwap'
  | 'unrecorded'

let outcomes: Readonly<Record<Step, typeof Outcome.Type>>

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

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'harness-test-passes-'))

  await Promise.all([
    Bun.write(join(directory, 'scripts/ci/test-passes-driver.ts'), driver),
    Bun.write(join(directory, '.gitignore'), '.cache\nnode_modules\n*.log\n'),
    Bun.write(join(directory, 'bunfig.toml'), '[test]\n'),
    Bun.write(join(directory, 'apps/web/src/base.css'), '.a {}\n'),
    Bun.write(join(directory, 'packages/demo/src/value.ts'), 'export const value = 1\n'),
    Bun.write(join(directory, alpha), "import './value.ts'\n"),
    Bun.write(join(directory, beta), "import 'bun:test'\n"),
  ])

  await Promise.all([
    ...['test-passes.ts', 'installed-packages.ts', 'select-tests.ts'].map((name) =>
      copyFile(join(import.meta.dirname, name), join(directory, 'scripts/ci', name)),
    ),
    symlink(join(repository, 'node_modules'), join(directory, 'node_modules')),
    Bun.spawn(['git', 'init', '--quiet'], { cwd: directory, env: inherited }).exited,
  ])

  const failed = await runTests(1)

  const passed = await runTests(0)

  const repeated = await runTests(0)

  const inCi = await runTests(0, { CI: 'true' })

  const fresh = await runTests(0, { HARNESS_FRESH_CHECKS: '1' })

  await appendFile(join(directory, 'packages/demo/src/value.ts'), 'export const other = 2\n')

  const importEdited = await runTests(0)

  await appendFile(join(directory, 'apps/web/src/base.css'), '.b {}\n')

  const stylesheetEdited = await runTests(0)

  await appendFile(join(directory, 'bunfig.toml'), 'smol = true\n')

  const configEdited = await runTests(0)

  await appendFile(join(directory, 'packages/demo/src/value.ts'), 'export const third = 3\n')

  const swapped = await runTests(0, {}, ['packages/demo/src/value.ts'])

  const afterSwap = await runTests(0)

  await rm(join(directory, '.cache'), { recursive: true })

  await writeFile(join(directory, '.cache'), '')

  const unrecorded = await runTests(0)

  outcomes = {
    failed,
    passed,
    repeated,
    inCi,
    fresh,
    importEdited,
    stylesheetEdited,
    configEdited,
    swapped,
    afterSwap,
    unrecorded,
  }
})

afterAll(() => rm(directory, { recursive: true, force: true }))

test('skips a passing test file until its inputs change, even during the run', () => {
  expect(outcomes).toMatchObject({
    passed: { exitCode: 0, ran: [alpha, beta] },
    repeated: { exitCode: 0, ran: [] },
    importEdited: { exitCode: 0, ran: [alpha] },
    stylesheetEdited: { exitCode: 0, ran: [alpha, beta] },
    configEdited: { exitCode: 0, ran: [alpha, beta] },
    swapped: { exitCode: 0, ran: [alpha] },
    afterSwap: { exitCode: 0, ran: [alpha] },
  })
})

test('runs every file after a failed run, in CI, and when fresh checks are requested', () => {
  expect(outcomes).toMatchObject({
    failed: { exitCode: 1, ran: [alpha, beta] },
    passed: { exitCode: 0, ran: [alpha, beta] },
    inCi: { exitCode: 0, ran: [alpha, beta] },
    fresh: { exitCode: 0, ran: [alpha, beta] },
  })
})

test('keeps the result of the run when its passes cannot be recorded', () => {
  expect(outcomes.unrecorded).toEqual({ exitCode: 0, ran: [alpha, beta] })
})
