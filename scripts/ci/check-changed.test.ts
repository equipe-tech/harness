import { afterAll, beforeAll, expect, test } from 'bun:test'
import { cp, mkdir, mkdtemp, readdir, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { Schema } from 'effect'

import { Validation } from '../captured-checks.ts'

const root = resolve(import.meta.dirname, '../..')
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))

const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) =>
      !name.startsWith('GIT_') &&
      ![
        'CI',
        'HARNESS_CHECK_BASE',
        'HARNESS_FRESH_CHECKS',
        'VALIDATION_SAMPLE_DIR',
        'VALIDATION_IPC',
      ].includes(name),
  ),
)

let home: string
let checkout: string
let samples: string
let insideFiles: ReadonlyArray<string>
let collision: string
let full: string
const original = '{"existing":true}'
const names = Array.from({ length: 128 }, (_, index) => `validation-${String(index)}.json`)

const sampleDirectory = async (prefix: string) => {
  const directory = await mkdtemp(join(home, prefix))

  if (process.platform === 'darwin') {
    expect(Bun.spawnSync(['/bin/chmod', '-N', directory]).exitCode).toBe(0)
  }

  return directory
}

const check = async (args: ReadonlyArray<string> = [], directory = '') => {
  const child = Bun.spawn([process.execPath, 'scripts/ci/check-changed.ts', ...args], {
    cwd: checkout,
    env: { ...fixtureEnvironment(), VALIDATION_SAMPLE_DIR: directory },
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
    ...env,
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
}

let outcomes: Readonly<
  Record<
    | 'absent'
    | 'hit'
    | 'alias'
    | 'afterAlias'
    | 'collision'
    | 'full'
    | 'changed'
    | 'malformed'
    | 'invalid'
    | 'fresh'
    | 'failure',
    Awaited<ReturnType<typeof check>>
  >
>

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'harness-changed-'))

  checkout = join(home, 'checkout')

  samples = await sampleDirectory('samples-')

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

  const inside = join(checkout, 'samples')
  const aliasRoot = join(home, 'alias')

  await symlink(checkout, aliasRoot)

  await mkdir(inside, { mode: 0o700 })

  const absent = await check([], samples)

  const hit = await check([], inside)

  const alias = await check([], join(aliasRoot, 'samples'))

  const afterAlias = await check()

  insideFiles = await readdir(inside)

  collision = await sampleDirectory('collision-')

  await Bun.write(join(collision, 'validation-1.json'), original)

  const withCollision = await check([], collision)

  full = await sampleDirectory('full-')

  await Promise.all(names.map((name) => Bun.write(join(full, name), '{}')))

  const atLimit = await check([], full)

  await Bun.write(join(checkout, 'change.md'), 'edit')

  const changed = await check()

  await Bun.write(
    join(checkout, '.cache/check-changed.json'),
    JSON.stringify({ fingerprint: 'not-a-digest', summary: 'old' }),
  )

  const malformed = await check()

  await Bun.write(join(checkout, '.cache/check-changed.json'), 'corrupt')

  const invalid = await check()

  const fresh = await check(['--no-cache'], join(checkout, 'change.md'))

  await Bun.write(
    join(checkout, 'apps/web/src/example.test.ts'),
    `
    import { test } from 'bun:test'
    test('Bun.WebView', () => { throw new Error('controlled test failure') })
  `,
  )

  const failure = await check()

  outcomes = {
    absent,
    hit,
    alias,
    afterAlias,
    collision: withCollision,
    full: atLimit,
    changed,
    malformed,
    invalid,
    fresh,
    failure,
  }
})

afterAll(() => rm(home, { recursive: true, force: true }))

test('empty suites retain the tree decision and do not invent child exits', () => {
  expect(outcomes.absent.tests).toMatchObject([
    {
      suite: 'core',
      reuse: 'tree-absent',
      selected: 0,
      outcome: 'skipped',
      exit: null,
      testMs: null,
    },
    {
      suite: 'browser',
      reuse: 'tree-absent',
      selected: 0,
      outcome: 'skipped',
      exit: null,
      testMs: null,
    },
  ])

  expect(outcomes.changed.tests).toMatchObject([
    { reuse: 'tree-changed' },
    { reuse: 'tree-changed' },
  ])

  expect(outcomes.invalid.tests).toMatchObject([
    { reuse: 'tree-invalid' },
    { reuse: 'tree-invalid' },
  ])

  expect(outcomes.malformed.command).toMatchObject([{ reuse: 'tree-invalid' }])

  expect(outcomes.fresh.tests).toMatchObject([{ reuse: 'no-cache' }, { reuse: 'no-cache' }])
})

test('a tree hit skips both verification and selection, unlike a reused verification', () => {
  expect(outcomes.hit).toMatchObject({
    exit: 0,
    tests: [],
    verify: [],
    command: [{ source: 'check:changed', reuse: 'tree-hit', stages: [] }],
  })

  expect(outcomes.invalid.verify).toMatchObject([
    { source: 'check:changed', reuse: 'hit', verifyMs: null },
  ])

  expect(outcomes.fresh.verify).toMatchObject([{ reuse: 'fresh', exit: 0 }])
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

test('sampling rejects the checkout and parent aliases without invalidating the next tree hit', () => {
  expect(insideFiles).toEqual([])

  expect(outcomes.alias.command).toMatchObject([{ reuse: 'tree-hit' }])

  expect(outcomes.afterAlias.command).toMatchObject([{ reuse: 'tree-hit' }])
})

test('a sample name collision preserves the original and writes one new report', async () => {
  expect(outcomes.collision.exit).toBe(0)

  expect(await Bun.file(join(collision, 'validation-1.json')).text()).toBe(original)

  expect((await readdir(collision)).toSorted()).toEqual(['validation-1.json', 'validation-2.json'])

  expect(decode(await Bun.file(join(collision, 'validation-2.json')).text())).toMatchObject({
    source: 'check:changed',
  })
})

test('a full sample directory stays at 128 entries without failing validation', async () => {
  expect(outcomes.full.exit).toBe(0)

  expect((await readdir(full)).toSorted()).toEqual(names.toSorted())
})

test('opt-in writes one private structured sample, and an unusable destination does not fail the check', async () => {
  expect(await readdir(samples)).toEqual(['validation-0.json'])

  const path = join(samples, 'validation-0.json')

  const sample = await Bun.file(path).text()

  expect((await stat(path)).mode & 0o777).toBe(0o600)

  expect(decode(sample)).toMatchObject({
    source: 'check:changed',
    stages: [{ report: { kind: 'verify', reuse: 'miss' } }, { name: 'core' }, { name: 'browser' }],
  })

  expect(sample).not.toContain(checkout)

  expect(sample).not.toContain('verify.sh')

  expect(outcomes.fresh.exit).toBe(0)
})

test('the command residual subtracts the union of overlapping checks only once', async () => {
  let now = 0
  const previous = process.env.VALIDATION_SAMPLE_DIR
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

  expect(process.env.VALIDATION_SAMPLE_DIR).toBe(previous)
})
