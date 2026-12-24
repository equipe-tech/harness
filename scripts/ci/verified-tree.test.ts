import { afterAll, beforeAll, expect, test } from 'bun:test'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const script = join(import.meta.dirname, 'verified-tree.ts')

const inherited = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !name.startsWith('GIT_') && name !== 'CI' && name !== 'HARNESS_FRESH_CHECKS',
  ),
)

type Outcome = { readonly exitCode: number; readonly runs: number }

let home: string
let outcomes: Readonly<Record<'reuse' | 'rejected' | 'fresh', ReadonlyArray<Outcome>>>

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

  await spawn(['git', 'init', '--quiet'])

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

  const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com']

  const first = await verify('true')

  await spawn(['git', 'add', '--all'])

  await spawn(['git', ...identity, 'commit', '--quiet', '--message', 'test: commit the files'])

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

  return [...failed, edited, await verify(edit)]
}

const verifyFresh = async () => {
  const { verify } = await createCheckout('fresh')

  return [
    await verify('true'),
    await verify('true', { CI: 'true' }),
    await verify('true', { HARNESS_FRESH_CHECKS: '1' }),
  ]
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'harness-verified-tree-test-'))

  const [reuse, rejected, fresh] = await Promise.all([
    verifyAcrossEdits(),
    verifyWithoutPass(),
    verifyFresh(),
  ])

  outcomes = { reuse, rejected, fresh }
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
  ])
})

test('ignores recorded passes in CI and when fresh checks are requested', () => {
  expect(outcomes.fresh).toEqual([
    { exitCode: 0, runs: 1 },
    { exitCode: 0, runs: 2 },
    { exitCode: 0, runs: 3 },
  ])
})
