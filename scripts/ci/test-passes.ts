import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { Option, Schema } from 'effect'

import { installedPackages } from './installed-packages.ts'
import { reachableFrom, suiteInputs } from './select-tests.ts'
import type { Suite } from './select-tests.ts'

type SuiteTests = { readonly suite: Suite; readonly files: ReadonlyArray<string> }

type Inputs = { readonly fingerprint: string; readonly changes: string }

type InputsByTest = ReadonlyMap<string, Inputs>

const root = resolve(import.meta.dirname, '../..')

const passesPath = join(root, '.cache/test-passes.json')

const lifetimeMs = 24 * 60 * 60 * 1000

const Passes = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Struct({ fingerprint: Schema.String, passedAt: Schema.Finite }),
  ),
)

const decodePasses = Schema.decodeUnknownOption(Passes)

const readPasses = (): typeof Passes.Type =>
  existsSync(passesPath)
    ? Option.getOrElse(decodePasses(readFileSync(passesPath, 'utf8')), () => ({}))
    : {}

const hashOf = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

const repositoryFiles = () => {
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

const testEnvironment = () =>
  Object.entries(process.env)
    .filter(
      ([name]) =>
        /^(?:HARNESS|STUB|CLAUDE|CODEX|BUN)_/u.test(name) &&
        !ignoredVariables.has(name) &&
        !name.startsWith('CLAUDE_CODE_'),
    )
    .toSorted(([left], [right]) => (left < right ? -1 : 1))

const readInputs = (suites: ReadonlyArray<SuiteTests>): InputsByTest => {
  const paths = repositoryFiles()
  const contents = new Map<string, string>()

  const describe = (path: string) => {
    const known = contents.get(path)
    const content = known ?? hashOf(readFileSync(join(root, path)))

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
        const reached = [...reachableFrom([file])].toSorted()

        return [
          file,
          {
            fingerprint: hashOf(JSON.stringify([sharedFingerprint, reached.map(describe)])),
            changes: hashOf(JSON.stringify([sharedChanges, reached.map(changedAt)])),
          },
        ]
      })
    }),
  )
}

const recordPasses = async (before: InputsByTest, suites: ReadonlyArray<SuiteTests>) => {
  const after = readInputs(suites)
  const passedAt = Date.now()

  const added = [...after].flatMap(([file, { fingerprint, changes }]) => {
    const started = before.get(file)

    return started?.fingerprint === fingerprint && started.changes === changes
      ? [[file, { fingerprint, passedAt }]]
      : []
  })

  const draft = `${passesPath}.${String(process.pid)}`

  await mkdir(join(root, '.cache'), { recursive: true })

  await writeFile(draft, JSON.stringify({ ...readPasses(), ...Object.fromEntries(added) }))

  await rename(draft, passesPath)
}

export const runUnpassedTests = async (
  suites: ReadonlyArray<SuiteTests>,
  run: (files: ReadonlyArray<string>) => Promise<number>,
): Promise<number> => {
  const files = suites.flatMap((suite) => suite.files)

  if (files.length === 0) {
    return 0
  }

  if (process.env.CI || process.env.HARNESS_FRESH_CHECKS) {
    return await run(files)
  }

  const before = readInputs(suites)
  const passes = readPasses()

  const pending = files.filter((file) => {
    const pass = passes[file]

    return (
      pass === undefined ||
      pass.fingerprint !== before.get(file)?.fingerprint ||
      Date.now() - pass.passedAt > lifetimeMs
    )
  })

  if (pending.length < files.length) {
    console.log(
      `${String(files.length - pending.length)} of ${String(files.length)} test file(s) already passed with the same inputs (HARNESS_FRESH_CHECKS=1 runs them again).`,
    )
  }

  if (pending.length === 0) {
    return 0
  }

  const exitCode = await run(pending)

  if (exitCode === 0) {
    const ran = suites.map(({ suite, files: all }) => ({
      suite,
      files: all.filter((file) => pending.includes(file)),
    }))

    await recordPasses(before, ran).catch((error: unknown) => {
      console.warn(`Could not record the passing test files: ${String(error)}`)
    })
  }

  return exitCode
}
