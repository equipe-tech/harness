#!/usr/bin/env bun
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { Option, Schema } from 'effect'

import { withBundledWorkers, withTemporaryFiles } from './run-tests.ts'
import { selectTests } from './select-tests.ts'
import { withSlotForFiles } from './test-slot.ts'

const root = resolve(import.meta.dirname, '../..')

const cachePath = join(root, '.cache', 'check-changed.json')

const CachedPassSchema = Schema.fromJsonString(
  Schema.Struct({
    fingerprint: Schema.String,
    summary: Schema.String,
  }),
)

const decodeCachedPass = Schema.decodeUnknownOption(CachedPassSchema)

type CheckChangedOptions = {
  readonly base: string | undefined
  readonly useCache: boolean
}

type StepResult = {
  readonly label: string
  readonly exitCode: number
  readonly output: string
}

const parseCheckChangedArgs = (args: ReadonlyArray<string>): CheckChangedOptions => {
  let base = process.env.HARNESS_CHECK_BASE
  let useCache = true

  for (const arg of args) {
    if (arg === '--no-cache') {
      useCache = false

      continue
    }

    if (arg.startsWith('--base=')) {
      base = arg.slice('--base='.length)

      continue
    }

    throw new Error(`Unknown option: ${arg}. Usage: check-changed.ts [--base=<ref>] [--no-cache]`)
  }

  return { base: base === '' ? undefined : base, useCache }
}

const git = (args: ReadonlyArray<string>, cwd = root): string => {
  const result = Bun.spawnSync(['git', ...args], { cwd })

  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString().trim()}`)
  }

  return result.stdout.toString()
}

const resolveBaseRef = (requested: string | undefined, cwd = root): string | undefined => {
  if (requested !== undefined) {
    return requested
  }

  const mergeBase = Bun.spawnSync(['git', 'merge-base', 'HEAD', 'origin/next'], { cwd })

  if (mergeBase.exitCode === 0) {
    const sha = mergeBase.stdout.toString().trim()

    if (sha.length > 0) {
      return sha
    }
  }

  return undefined
}

const collectChangedFiles = (base: string, cwd = root): ReadonlyArray<string> => {
  const tracked = git(['diff', '--name-only', '--no-renames', '-z', base], cwd)
    .split('\0')
    .filter((line) => line !== '')

  const untracked = git(['ls-files', '--others', '--exclude-standard', '-z'], cwd)
    .split('\0')
    .filter((line) => line !== '')

  return [...new Set([...tracked, ...untracked])].toSorted()
}

const computeTreeFingerprint = (
  base: string | undefined,
  files: ReadonlyArray<string>,
  cwd = root,
): string => {
  const hash = createHash('sha256')

  hash.update(`bun:${Bun.version}\n`)

  hash.update(`base:${base === undefined ? 'none' : git(['rev-parse', base], cwd).trim()}\n`)

  hash.update(`head:${git(['rev-parse', 'HEAD'], cwd).trim()}\n`)

  hash.update(`status:\n${git(['status', '--porcelain=v1', '-uall', '-z'], cwd)}\n`)

  for (const file of files) {
    hash.update(`file:${file}\0`)

    const absolute = join(cwd, file)

    if (existsSync(absolute)) {
      hash.update(readFileSync(absolute))
    } else {
      hash.update('<deleted>')
    }

    hash.update('\0')
  }

  return hash.digest('hex')
}

const runStep = async (
  label: string,
  command: ReadonlyArray<string>,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<StepResult> => {
  const child = Bun.spawn([...command], {
    cwd: root,
    env: { ...process.env, ...extraEnv },
    stdout: 'pipe',
    stderr: 'pipe',
  })

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])

  return { label, exitCode, output: `${stdout}${stderr}` }
}

const main = async () => {
  const options = parseCheckChangedArgs(process.argv.slice(2))
  const base = resolveBaseRef(options.base)
  const changed = base === undefined ? undefined : collectChangedFiles(base)
  const hashedFiles = changed ?? collectChangedFiles('HEAD')
  const fingerprint = computeTreeFingerprint(base, hashedFiles)

  if (options.useCache && existsSync(cachePath)) {
    const cached = Option.getOrUndefined(decodeCachedPass(readFileSync(cachePath, 'utf8')))

    if (cached !== undefined && cached.fingerprint === fingerprint) {
      const scope =
        changed === undefined
          ? 'full suite (base unavailable)'
          : `${String(changed.length)} changed file(s)`

      console.log(`check:changed: cached pass (${scope}) - ${cached.summary}`)

      return
    }
  }

  const coreSelection = selectTests('core', changed)
  const browserSelection = selectTests('browser', changed)
  const results: Array<StepResult> = []

  results.push(
    await runStep(
      'verify',
      ['bash', 'scripts/verify.sh'],
      options.useCache ? {} : { HARNESS_FRESH_CHECKS: '1' },
    ),
  )

  if (coreSelection.files.length > 0) {
    results.push(
      await withSlotForFiles(coreSelection.files, () =>
        withBundledWorkers((workerEnv) =>
          runStep(
            `core (${String(coreSelection.files.length)} file(s))`,
            [
              process.execPath,
              'test',
              '--parallel',
              '--isolate=modules',
              '--randomize',
              ...coreSelection.files.map((file) => `./${file}`),
            ],
            workerEnv,
          ),
        ),
      ),
    )
  } else {
    results.push({ label: 'core (skipped - 0 files)', exitCode: 0, output: '' })
  }

  if (browserSelection.files.length > 0) {
    results.push(
      await withSlotForFiles(browserSelection.files, () =>
        withTemporaryFiles((env) =>
          runStep(
            `browser (${String(browserSelection.files.length)} file(s))`,
            [
              process.execPath,
              'test',
              '--parallel',
              '--isolate=modules',
              '--randomize',
              ...browserSelection.files.map((file) => `./${file}`),
            ],
            env,
          ),
        ),
      ),
    )
  } else {
    results.push({ label: 'browser (skipped - 0 files)', exitCode: 0, output: '' })
  }

  for (const result of results) {
    console.log(`${result.exitCode === 0 ? 'ok  ' : 'FAIL'} ${result.label}`)

    if (result.exitCode !== 0 && result.output.length > 0) {
      console.log(result.output.trimEnd())
    }
  }

  if (results.some((result) => result.exitCode !== 0)) {
    process.exit(1)
  }

  const summary = results.map((result) => result.label).join(', ')

  await mkdir(join(root, '.cache'), { recursive: true })

  await writeFile(cachePath, `${JSON.stringify({ fingerprint, summary }, undefined, 2)}\n`)
}

if (import.meta.main) {
  await main()
}
