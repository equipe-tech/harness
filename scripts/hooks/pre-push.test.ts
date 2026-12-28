import { afterAll, beforeAll, expect, test } from 'bun:test'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Schema } from 'effect'

import { waitingMessage } from '../ci/test-slot.ts'

const hook = join(import.meta.dirname, 'pre-push.ts')
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))

const inherited = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) =>
      !name.startsWith('GIT_') && !['VALIDATION_SAMPLE_DIR', 'VALIDATION_IPC'].includes(name),
  ),
)

const fixture = { ...inherited, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }

let repository = ''
let startedSuites: ReadonlyArray<string> = []
let deletion: ReturnType<typeof Bun.spawnSync>

const git = async (...args: ReadonlyArray<string>) => {
  const child = Bun.spawn(
    [
      'git',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.com',
      ...args,
    ],
    { cwd: repository, env: fixture, stdout: 'ignore', stderr: 'inherit' },
  )

  expect(await child.exited).toBe(0)
}

const push = async (mode: string, toRef = '') => {
  const child = Bun.spawn([process.execPath, hook], {
    cwd: repository,
    env: { ...fixture, CI: '', FIXTURE_MODE: mode, HK_FROM_REF: '', HK_TO_REF: toRef },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const [stdout, stderr, exitCode] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ])

  const reports = stderr.split('\n').filter((line) => line.startsWith('test-run '))
  const summaries = stderr.split('\n').filter((line) => line.startsWith('validation-run '))

  return {
    stdout,
    stderr,
    exitCode,
    reports: reports.map((line) => decode(line.slice(9))),
    summaries: summaries.map((line) => decode(line.slice('validation-run '.length))),
  }
}

let invalidGit: Awaited<ReturnType<typeof push>>
let rejected: Awaited<ReturnType<typeof push>>
let failure: Awaited<ReturnType<typeof push>>
let success: Awaited<ReturnType<typeof push>>
let stopped: Awaited<ReturnType<typeof push>>
let mismatch: Awaited<ReturnType<typeof push>>
let mismatchSuites: ReadonlyArray<string> = []

beforeAll(async () => {
  repository = await mkdtemp(join(tmpdir(), 'harness-pre-push-'))

  const started = join(repository, 'started.txt')

  await mkdir(join(repository, 'scripts/hooks'), { recursive: true })

  await mkdir(join(repository, 'scripts/ci'), { recursive: true })

  await appendFile(started, '')

  await writeFile(join(repository, 'scripts/hooks/secret-scan.ts'), '')

  await writeFile(join(repository, 'scripts/verify.sh'), 'exit 0\n')

  await writeFile(
    join(repository, 'scripts/ci/run-tests.ts'),
    `import { appendFileSync } from 'node:fs'
const suite = process.argv[2]
appendFileSync(${JSON.stringify(started)}, suite + '\\n')
const passed = process.env.FIXTURE_MODE === 'pass' || process.env.FIXTURE_MODE === 'mismatch'
const report = { kind: 'test', suite, reuse: 'fresh', selected: 1, reused: 0, pending: 1,
  slot: 'none', waitMs: 0, testMs: 23, exit: passed ? 0 : 7, outcome: passed ? 'passed' : 'failed',
  totalMs: 31, residualMs: 8 }
if (process.env.FIXTURE_MODE === 'stop') {
  console.error('test-run ' + JSON.stringify(report))
  process.exit(11)
}
console.log(${JSON.stringify(waitingMessage)})
console.log('core stdout')
process.stderr.write('unterminated')
process.send?.({ ...report, extra: 'private test output' })
process.send?.(report)
console.error(' after test-run text')
process.exitCode = process.env.FIXTURE_MODE === 'mismatch' ? 7 : report.exit
`,
  )

  invalidGit = await push('fail')

  await git('init', '--quiet')

  await git('commit', '--quiet', '--no-gpg-sign', '--allow-empty', '--message', 'fixture')

  await git('commit', '--quiet', '--no-gpg-sign', '--allow-empty', '--message', 'new head')

  rejected = await push('fail', 'HEAD~1')

  failure = await push('fail')

  startedSuites = (await readFile(started, 'utf8')).split('\n').filter((suite) => suite !== '')

  success = await push('pass')

  stopped = await push('stop')

  await writeFile(started, '')

  mismatch = await push('mismatch')

  mismatchSuites = (await readFile(started, 'utf8')).trim().split('\n')

  deletion = Bun.spawnSync(
    [
      process.execPath,
      hook,
      '--from-ref=2b397d350000000000000000000000000000000a',
      `--to-ref=${'0'.repeat(40)}`,
    ],
    { cwd: repository, env: fixture },
  )
})

afterAll(() => rm(repository, { recursive: true, force: true }))

test('a different push target is rejected before checks with the original diagnostic', () => {
  expect(rejected.exitCode).toBe(1)

  expect(rejected.stderr).toContain('Refusing to validate pre-push: pushing HEAD~1')

  expect(rejected.summaries).toEqual([expect.objectContaining({ outcome: 'failed', stages: [] })])

  expect(rejected.stdout).toBe('')
})

test('an initial Git exception produces an error summary without starting checks', () => {
  expect(invalidGit.exitCode).toBe(1)

  expect(invalidGit.summaries).toEqual([expect.objectContaining({ outcome: 'error', stages: [] })])

  expect(invalidGit.stdout).toBe('')
})

test('a failed core suite rejects the push before the browser suite starts', () => {
  expect(startedSuites).toEqual(['core'])

  expect(failure.exitCode).toBe(1)
})

test('a passing report cannot override a failed core process', () => {
  expect(mismatch.reports).toMatchObject([{ suite: 'core', outcome: 'passed', exit: 0 }])

  expect(mismatch.exitCode).toBe(1)

  expect(mismatchSuites).toEqual(['core'])

  expect(mismatch.summaries).toMatchObject([
    {
      outcome: 'failed',
      stages: expect.arrayContaining([
        expect.objectContaining({ name: 'core', exit: 7, reported: true }),
      ]),
    },
  ])
})

test('a failed suite forwards its report once on stderr and keeps partial diagnostics', () => {
  expect(failure.reports).toMatchObject([
    { source: 'pre-push', suite: 'core', outcome: 'failed', exit: 7 },
  ])

  expect(failure.stderr).not.toContain('private test output')

  expect(failure.stdout).not.toContain('test-run {')

  expect(failure.stdout).toContain('core stdout\nunterminated after test-run text\n')
})

test('a suite that waits for another run says so before the results', () => {
  expect(failure.stdout.split('\n')[0]).toBe(waitingMessage)
})

test('successful suites expose one report each only on stderr without captured output', () => {
  expect(success.exitCode).toBe(0)

  expect(success.reports).toMatchObject([
    { suite: 'core', exit: 0 },
    { suite: 'browser', exit: 0 },
  ])

  expect(success.stdout).not.toContain('test-run ')

  expect(success.stdout).not.toContain('core stdout')

  expect(success.stderr).not.toContain('private test output')
})

test('a runner that dies without reporting cannot promote a convincing diagnostic', () => {
  expect(stopped.exitCode).toBe(1)

  expect(stopped.reports).toEqual([])

  expect(stopped.stdout).toContain('test-run {"kind":"test"')

  expect(stopped.stderr).toContain('"exit":11,"reported":false')
})

test('a push that only deletes a remote branch passes without running checks', () => {
  expect({
    exitCode: deletion.exitCode,
    stdout: String(deletion.stdout),
    stderr: String(deletion.stderr),
  }).toEqual({ exitCode: 0, stdout: '', stderr: '' })
})
