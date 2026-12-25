import { afterAll, beforeAll, expect, test } from 'bun:test'
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const script = join(import.meta.dirname, './verified-tree.ts')

const inherited = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !name.startsWith('GIT_') && name !== 'CI' && name !== 'HARNESS_FRESH_CHECKS',
  ),
)

type Outcome = { readonly exitCode: number; readonly runs: number }

let home: string

let outcomes: Readonly<
  Record<'reuse' | 'rejected' | 'fresh' | 'hidden' | 'unrecorded', ReadonlyArray<Outcome>>
>

const createCheckout = async (name: string) => {
  const directory = join(home, name)
  const runs = join(home, `${name}.runs`)

  const spawn = (command: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
    Bun.spawn([...command], {
      cwd: directory,
      env: { ...inherited, ...env },
      stdout: 'ignore',
      stderr: 'inherit',
    }).exited

  await Bun.write(join(directory, 'source.txt'), 'first\n')

  await writeFile(join(directory, '.gitignore'), '.cache\n')

  expect(await spawn(['git', 'init', '--quiet'])).toBe(0)

  const verify = async (
    check: string,
    env: Readonly<Record<string, string>> = {},
  ): Promise<Outcome> => {
    const exitCode = await spawn(
      [process.execPath, script, 'sh', '-c', `echo run >> '${runs}'; ${check}`],
      env,
    )

    return { exitCode, runs: (await Bun.file(runs).text()).split('\n').length - 1 }
  }

  return { directory, spawn, verify }
}

const verifyAcrossEdits = async () => {
  const { directory, spawn, verify } = await createCheckout('reuse')

  const settings = [
    'user.name=Test',
    'user.email=test@example.com',
    'commit.gpgSign=false',
    'core.hooksPath=/dev/null',
  ].flatMap((setting) => ['-c', setting])

  const first = await verify('true')

  expect(await spawn(['git', 'add', '--all'])).toBe(0)

  expect(
    await spawn(['git', ...settings, 'commit', '--quiet', '--message', 'test: commit the files']),
  ).toBe(0)

  const committed = await verify('true')

  await writeFile(join(directory, 'untracked.txt'), 'new\n')

  const added = await verify('true')

  await appendFile(join(directory, 'source.txt'), 'second\n')

  return [first, committed, added, await verify('true')]
}

const verifyWithoutPass = async () => {
  const { directory, verify } = await createCheckout('rejected')

  const edit = 'echo edit >> source.txt'

  const failed = [await verify('exit 3'), await verify('exit 3')]

  const edited = await verify(edit)

  await writeFile(join(directory, 'source.txt'), 'first\n')

  const rejectedEdit = await verify(edit)

  await writeFile(join(directory, 'source.txt'), 'first\n')

  const swap = 'echo swapped > source.txt; echo first > source.txt'

  return [...failed, edited, rejectedEdit, await verify(swap), await verify(swap)]
}

const verifyFresh = async () => {
  const { verify } = await createCheckout('fresh')

  const flaky = 'test -z "$FAIL"'

  return [
    await verify('true'),
    await verify('true', { CI: 'true' }),
    await verify('true', { HARNESS_FRESH_CHECKS: '1' }),
    await verify(flaky),
    await verify(flaky, { FAIL: '1' }),
    await verify(flaky, { FAIL: '1', HARNESS_FRESH_CHECKS: '1' }),
    await verify(flaky, { FAIL: '1' }),
  ]
}

const verifyHiddenChanges = async () => {
  const { directory, spawn, verify } = await createCheckout('hidden')

  await writeFile(join(directory, '.gitignore'), '.cache\nnode_modules\ntmp\n')

  await mkdir(join(directory, 'node_modules/.bun/demo'), { recursive: true })

  await symlink('.bun/demo', join(directory, 'node_modules/demo'))

  expect(await spawn(['git', 'add', '--all'])).toBe(0)

  expect(await spawn(['git', 'update-index', '--assume-unchanged', 'source.txt'])).toBe(0)

  const first = await verify('true')

  await writeFile(join(directory, 'source.txt'), 'other\n')

  const flagged = await verify('true')

  await Bun.write(join(directory, 'apps/web/src/tmp/local.css'), '.a {}\n')

  const ignored = await verify('true')

  await rm(join(directory, 'node_modules/demo'))

  return [first, flagged, ignored, await verify('true'), await verify('true')]
}

const verifyWithoutRecord = async () => {
  const blocked = await createCheckout('blocked')

  const exported = await createCheckout('exported')

  await writeFile(join(blocked.directory, '.cache'), '')

  await rm(join(exported.directory, '.git'), { recursive: true })

  return [
    await blocked.verify('true'),
    await exported.verify('true'),
    await exported.verify('exit 3'),
  ]
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'harness-verified-tree-test-'))

  const [reuse, rejected, fresh, hidden, unrecorded] = await Promise.all([
    verifyAcrossEdits(),
    verifyWithoutPass(),
    verifyFresh(),
    verifyHiddenChanges(),
    verifyWithoutRecord(),
  ])

  outcomes = { reuse, rejected, fresh, hidden, unrecorded }
})

afterAll(() => rm(home, { recursive: true, force: true }))

test('reuses a pass for the same files after a commit and runs again after an edit', () => {
  expect(outcomes.reuse).toEqual([
    { exitCode: 0, runs: 1 },
    { exitCode: 0, runs: 1 },
    { exitCode: 0, runs: 2 },
    { exitCode: 0, runs: 3 },
  ])
})

test('runs again after a failure or a file change during the run', () => {
  expect(outcomes.rejected).toEqual([
    { exitCode: 3, runs: 1 },
    { exitCode: 3, runs: 2 },
    { exitCode: 0, runs: 3 },
    { exitCode: 0, runs: 4 },
    { exitCode: 0, runs: 5 },
    { exitCode: 0, runs: 6 },
  ])
})

test('ignores recorded passes in CI and for fresh checks, and drops one that fails', () => {
  expect(outcomes.fresh).toEqual([
    { exitCode: 0, runs: 1 },
    { exitCode: 0, runs: 2 },
    { exitCode: 0, runs: 3 },
    { exitCode: 0, runs: 4 },
    { exitCode: 0, runs: 4 },
    { exitCode: 1, runs: 5 },
    { exitCode: 1, runs: 6 },
  ])
})

test('runs again when Git hides an edit, an ignored source appears, or a package link is lost', () => {
  expect(outcomes.hidden).toEqual([
    { exitCode: 0, runs: 1 },
    { exitCode: 0, runs: 2 },
    { exitCode: 0, runs: 3 },
    { exitCode: 0, runs: 4 },
    { exitCode: 0, runs: 4 },
  ])
})

test('keeps the result of the checks when a pass cannot be recorded', () => {
  expect(outcomes.unrecorded).toEqual([
    { exitCode: 0, runs: 1 },
    { exitCode: 0, runs: 1 },
    { exitCode: 3, runs: 2 },
  ])
})
