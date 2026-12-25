import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { installedPackages } from './installed-packages.ts'
import { forgetDependencies, reachableFrom, readerInputs, suiteInputs } from './select-tests.ts'
import type { Suite } from './select-tests.ts'

type SuiteTests = { readonly suite: Suite; readonly files: ReadonlyArray<string> }

type Inputs = { readonly fingerprint: string; readonly changes: string }

type InputsByTest = ReadonlyMap<string, Inputs>

const root = resolve(import.meta.dirname, '../..')

const passes = join(root, '.cache/test-passes')

const lifetimeMs = 24 * 60 * 60 * 1000

const selector = 'scripts/ci/select-tests.ts'

const hashOf = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

const repositoryFiles = (): ReadonlyArray<string> => {
  const result = Bun.spawnSync(
    ['git', 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd: root },
  )

  if (result.exitCode !== 0) {
    throw new Error(`git ls-files failed: ${result.stderr.toString()}`)
  }

  return [...new Set(result.stdout.toString().split('\0'))]
    .filter((path) => path !== '' && existsSync(join(root, path)))
    .toSorted()
}

const ignoredVariables = new Set(['HARNESS_DATABASE', 'HARNESS_PORT', 'HARNESS_FRESH_CHECKS'])

const testVariable =
  /^(?:(?:HARNESS|STUB|CLAUDE|CODEX|BUN|GIT_CONFIG)_.+|GIT_(?:CEILING_DIRECTORIES|COMMON_DIR|DIR|INDEX_FILE|OBJECT_DIRECTORY|WORK_TREE))$/u

const testEnvironment = () =>
  Object.entries(process.env)
    .filter(
      ([name]) =>
        testVariable.test(name) &&
        !ignoredVariables.has(name) &&
        !/^(?:CLAUDE_CODE|BUN_INTERNAL)_/u.test(name),
    )
    .toSorted(([left], [right]) => (left < right ? -1 : 1))

const contentOf = (path: string) => {
  const absolute = join(root, path)
  const stats = lstatSync(absolute)

  if (stats.isSymbolicLink()) {
    return `link ${readlinkSync(absolute)}`
  }

  return stats.isFile() ? hashOf(readFileSync(absolute)) : 'other'
}

const readInputs = (suites: ReadonlyArray<SuiteTests>): InputsByTest => {
  forgetDependencies()

  const paths = repositoryFiles()
  const readers = readerInputs(paths)
  const contents = new Map<string, string>()

  const describe = (path: string) => {
    const content = contents.get(path) ?? contentOf(path)

    contents.set(path, content)

    return [path, content]
  }

  const changedAt = (path: string) => {
    const { ino, ctimeMs } = lstatSync(join(root, path))

    return [path, ino, ctimeMs]
  }

  const machine = [
    Bun.version,
    process.platform,
    process.arch,
    testEnvironment(),
    installedPackages(root),
  ]

  return new Map(
    suites.flatMap(({ suite, files }) => {
      const shared = suiteInputs(suite, paths)
      const sharedFingerprint = hashOf(JSON.stringify([machine, shared.map(describe)]))
      const sharedChanges = hashOf(JSON.stringify(shared.map(changedAt)))

      return files.map((file): [string, Inputs] => {
        const modules = reachableFrom([file])
        const loaded = readers.filter(({ reader }) => modules.has(reader)).map(({ path }) => path)
        const listed = modules.has(selector) ? paths : []
        const read = [...new Set([...modules, ...loaded, ...listed])].toSorted()

        return [
          file,
          {
            fingerprint: hashOf(JSON.stringify([file, sharedFingerprint, read.map(describe)])),
            changes: hashOf(JSON.stringify([sharedChanges, read.map(changedAt)])),
          },
        ]
      })
    }),
  )
}

const recordedAt = (path: string) => {
  try {
    const recorded = lstatSync(path)

    return recorded.isFile() ? Math.floor(recorded.mtimeMs) : undefined
  } catch {
    return undefined
  }
}

const isCurrentPass = (path: string) => {
  const age = Date.now() - (recordedAt(path) ?? 0)

  return age >= 0 && age <= lifetimeMs
}

const hasPassed = (inputs: Inputs | undefined) =>
  inputs !== undefined && isCurrentPass(join(passes, inputs.fingerprint))

const recordPasses = async (before: InputsByTest, suites: ReadonlyArray<SuiteTests>) => {
  await mkdir(passes, { recursive: true })

  if (realpathSync(passes) !== join(realpathSync(root), '.cache/test-passes')) {
    throw new Error(`${passes} is outside this checkout`)
  }

  const expired = (await readdir(passes)).filter(
    (name) => /^[0-9a-f]{64}$/u.test(name) && !isCurrentPass(join(passes, name)),
  )

  await Promise.all(expired.map((name) => rm(join(passes, name), { force: true })))

  const unchanged = [...readInputs(suites)].filter(([file, { fingerprint, changes }]) => {
    const started = before.get(file)

    return started?.fingerprint === fingerprint && started.changes === changes
  })

  await Promise.all(
    unchanged.map(([, { fingerprint }]) => writeFile(join(passes, fingerprint), '')),
  )
}

const forgetPasses = async (before: InputsByTest, files: ReadonlyArray<string>) => {
  const fingerprints = files.flatMap((file) => before.get(file)?.fingerprint ?? [])

  await Promise.all(fingerprints.map((name) => rm(join(passes, name), { force: true })))
}

const warn = (cause: unknown) => {
  console.warn(`Could not reuse or record test passes: ${String(cause)}`)

  return undefined
}

const readInputsIfPossible = (suites: ReadonlyArray<SuiteTests>) => {
  try {
    return readInputs(suites)
  } catch (error) {
    return warn(error)
  }
}

export const runUnpassedTests = async (
  suites: ReadonlyArray<SuiteTests>,
  run: (files: ReadonlyArray<string>) => Promise<number>,
  reuse = !process.env.HARNESS_FRESH_CHECKS,
): Promise<number> => {
  const files = suites.flatMap((suite) => suite.files)

  if (files.length === 0) {
    return 0
  }

  if (process.env.CI) {
    return await run(files)
  }

  const before = readInputsIfPossible(suites)

  const pending =
    before === undefined || !reuse ? files : files.filter((file) => !hasPassed(before.get(file)))

  if (pending.length < files.length) {
    console.log(
      `${String(files.length - pending.length)} of ${String(files.length)} test file(s) already passed with the same inputs (HARNESS_FRESH_CHECKS=1 runs them again).`,
    )
  }

  if (pending.length === 0) {
    return 0
  }

  const exitCode = await run(pending)

  if (before === undefined) {
    return exitCode
  }

  if (exitCode === 0) {
    const ran = new Set(pending)

    const recorded = suites.map(({ suite, files: all }) => ({
      suite,
      files: all.filter((file) => ran.has(file)),
    }))

    await recordPasses(before, recorded).catch(warn)
  } else {
    await forgetPasses(before, pending).catch(warn)
  }

  return exitCode
}
