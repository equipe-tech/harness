import { afterAll, beforeAll, expect, test } from 'bun:test'
import { cp, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Schema } from 'effect'

import { Validation } from '../captured-checks.ts'
import { inheritedEnvironment } from './inherited-environment.test-utils.ts'

const root = resolve(import.meta.dirname, '../..')
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))

let home: string
let checkout: string

const check = async (...args: ReadonlyArray<string>) => {
  const child = Bun.spawn([process.execPath, 'scripts/ci/check-changed.ts', ...args], {
    cwd: checkout,
    env: fixtureEnvironment(),
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ])

  const reports = (prefix: string) =>
    stderr
      .split('\n')
      .filter((line) => line.startsWith(prefix))
      .map((line) => decode(line.slice(prefix.length)))

  return {
    exit,
    stdout,
    tests: reports('test-run '),
    verify: reports('verify-run '),
    command: reports('validation-run '),
  }
}

function fixtureEnvironment() {
  return {
    ...inheritedEnvironment,
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
}

let outcomes: Awaited<ReturnType<typeof runScenarios>>

const runScenarios = async () => {
  home = await mkdtemp(join(tmpdir(), 'harness-changed-'))

  checkout = join(home, 'checkout')

  await cp(import.meta.dirname, join(checkout, 'scripts/ci'), {
    recursive: true,
    filter: (path) => !path.endsWith('.test.ts'),
  })

  await Promise.all([
    ...['scripts/captured-checks.ts', 'dev/scripts/workspace-packages.ts'].map((path) =>
      cp(join(root, path), join(checkout, path)),
    ),
    Bun.write(join(checkout, '.gitignore'), '.cache\nnode_modules\n'),
    Bun.write(join(checkout, 'scripts/verify.sh'), 'exec bun scripts/ci/verified-tree.ts true\n'),
    symlink(join(root, 'node_modules'), join(checkout, 'node_modules')),
  ])

  const git = (...args: ReadonlyArray<string>) =>
    Bun.spawn(['git', '-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: checkout,
      env: fixtureEnvironment(),
    }).exited

  expect(await git('init', '--quiet')).toBe(0)

  expect(
    await git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.com',
      'commit',
      '--quiet',
      '--allow-empty',
      '--no-gpg-sign',
      '-m',
      'fixture',
    ),
  ).toBe(0)

  const empty = await check()

  const webTest = (body: string) =>
    Bun.write(
      join(checkout, 'apps/web/src/example.test.ts'),
      `import { test } from 'bun:test'\ntest('Bun.WebView', () => { ${body} })\n`,
    )

  await webTest('')

  const passed = await check()

  const repeated = await check()

  const fresh = await check('--no-cache')

  await webTest("throw new Error('controlled test failure')")

  return { empty, passed, repeated, fresh, failure: await check() }
}

beforeAll(async () => {
  outcomes = await runScenarios()
})

afterAll(() => rm(home, { recursive: true, force: true }))

test('empty suites pass without inventing child exits', () => {
  const skipped = { reuse: 'empty', selected: 0, outcome: 'skipped', exit: null, testMs: null }

  expect(outcomes.empty).toMatchObject({
    exit: 0,
    tests: [
      { suite: 'core', ...skipped },
      { suite: 'browser', ...skipped },
    ],
    verify: [{ source: 'check:changed', reuse: 'miss', exit: 0 }],
    command: [{ source: 'check:changed', outcome: 'passed' }],
  })
})

test('a repeated check reuses the recorded passes, and --no-cache runs everything again', () => {
  expect(outcomes.passed.tests).toMatchObject([
    { suite: 'core' },
    { suite: 'browser', reuse: 'checked', pending: 1, exit: 0 },
  ])

  expect(outcomes.repeated).toMatchObject({
    exit: 0,
    tests: [{ suite: 'core' }, { suite: 'browser', reused: 1, pending: 0, exit: null }],
    verify: [{ reuse: 'hit', verifyMs: null }],
  })

  expect(outcomes.fresh).toMatchObject({
    exit: 0,
    tests: [{ suite: 'core' }, { suite: 'browser', reuse: 'fresh', pending: 1, exit: 0 }],
    verify: [{ reuse: 'fresh', exit: 0 }],
  })
})

test('a failed child retains diagnostics and fails the enclosing command', () => {
  expect(outcomes.failure).toMatchObject({
    exit: 1,
    tests: [
      { suite: 'core', selected: 0 },
      { suite: 'browser', outcome: 'failed', exit: 1 },
    ],
    command: [{ outcome: 'failed' }],
  })

  expect(outcomes.failure.stdout).toContain('controlled test failure')
})

test('the command residual subtracts the union of overlapping checks only once', async () => {
  let now = 0
  const command = new Validation('pre-push', () => now)
  const done = Promise.withResolvers<{ label: string; exitCode: number; output: string }>()

  now = 10

  const scan = command.stage('scan', () => done.promise)

  now = 15

  await command.stage('verify', async () => {
    now = 25

    return { label: 'verify', exitCode: 0, output: '' }
  })

  now = 30

  done.resolve({ label: 'scan', exitCode: 0, output: '' })

  await scan

  now = 35

  expect(command.summary('passed')).toMatchObject({ totalMs: 35, residualMs: 15 })
})
