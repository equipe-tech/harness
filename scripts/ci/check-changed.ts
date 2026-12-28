#!/usr/bin/env bun
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { Option, Schema } from 'effect'

import { reportChecks, runCheck, Validation } from '../captured-checks.ts'
import { testCommand, withBundledWorkers, withTemporaryFiles } from './run-tests.ts'
import { allSuites, selectTests } from './select-tests.ts'
import { runReported, TestRun } from './test-run.ts'
import { withSlotForFiles } from './test-slot.ts'

const root = resolve(import.meta.dirname, '../..')

const cachePath = join(root, '.cache', 'check-changed.json')

const CachedPassSchema = Schema.fromJsonString(
  Schema.Struct({
    fingerprint: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
    summary: Schema.String,
  }),
)

const decodeCachedPass = Schema.decodeUnknownOption(CachedPassSchema)

type CheckChangedOptions = {
  readonly base: string | undefined
  readonly useCache: boolean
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

const git = (args: ReadonlyArray<string>): string => {
  const result = Bun.spawnSync(['git', ...args], { cwd: root })

  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString().trim()}`)
  }

  return result.stdout.toString()
}

const resolveBaseRef = (requested: string | undefined): string | undefined => {
  if (requested !== undefined) {
    return requested
  }

  const mergeBase = Bun.spawnSync(['git', 'merge-base', 'HEAD', 'origin/next'], { cwd: root })

  if (mergeBase.exitCode === 0) {
    const sha = mergeBase.stdout.toString().trim()

    if (sha.length > 0) {
      return sha
    }
  }

  return undefined
}

const collectChangedFiles = (base: string): ReadonlyArray<string> => {
  const tracked = git(['diff', '--name-only', '--no-renames', '-z', base])
    .split('\0')
    .filter((line) => line !== '')

  const untracked = git(['ls-files', '--others', '--exclude-standard', '-z'])
    .split('\0')
    .filter((line) => line !== '')

  return [...new Set([...tracked, ...untracked])].toSorted()
}

const computeTreeFingerprint = (base: string | undefined, files: ReadonlyArray<string>): string => {
  const hash = createHash('sha256')

  hash.update(`bun:${Bun.version}\n`)

  hash.update(`base:${base === undefined ? 'none' : git(['rev-parse', base]).trim()}\n`)

  hash.update(`head:${git(['rev-parse', 'HEAD']).trim()}\n`)

  hash.update(`status:\n${git(['status', '--porcelain=v1', '-uall', '-z'])}\n`)

  for (const file of files) {
    hash.update(`file:${file}\0`)

    const absolute = join(root, file)

    if (existsSync(absolute)) {
      hash.update(readFileSync(absolute))
    } else {
      hash.update('<deleted>')
    }

    hash.update('\0')
  }

  return hash.digest('hex')
}

const main = async (validation: Validation) => {
  const options = parseCheckChangedArgs(process.argv.slice(2))
  const base = resolveBaseRef(options.base)
  const changed = base === undefined ? undefined : collectChangedFiles(base)
  const hashedFiles = changed ?? collectChangedFiles('HEAD')
  const fingerprint = computeTreeFingerprint(base, hashedFiles)

  let reuse: 'tree-absent' | 'tree-changed' | 'tree-invalid' | 'no-cache' = options.useCache
    ? 'tree-absent'
    : 'no-cache'

  if (options.useCache && existsSync(cachePath)) {
    const cached = Option.getOrUndefined(decodeCachedPass(readFileSync(cachePath, 'utf8')))

    if (cached !== undefined && cached.fingerprint === fingerprint) {
      const scope =
        changed === undefined
          ? 'full suite (base unavailable)'
          : `${String(changed.length)} changed file(s)`

      console.log(`check:changed: cached pass (${scope}) - ${cached.summary}`)

      validation.reuse = 'tree-hit'

      return true
    }

    reuse = cached === undefined ? 'tree-invalid' : 'tree-changed'
  }

  validation.reuse = reuse

  const selections = allSuites.map((suite) => ({
    suite,
    files: selectTests(suite, changed).files,
  }))

  const results = [
    await validation.stage('verify', (capture) =>
      runCheck('verify', ['bash', 'scripts/verify.sh'], {
        cwd: root,
        env: { ...process.env, ...(!options.useCache && { HARNESS_FRESH_CHECKS: '1' }) },
        capture,
      }),
    ),
  ]

  for (const { suite, files } of selections) {
    const result = await validation.stage(suite, (capture) => {
      const metrics = new TestRun(suite)

      metrics.bypass(reuse, files.length)

      const runFiles = (extraEnv: Readonly<Record<string, string>>) =>
        runCheck(
          `${suite} (${String(files.length)} file(s))`,
          testCommand(files.map((file) => `./${file}`)),
          { cwd: root, env: { ...process.env, ...extraEnv }, metrics },
        )

      const run = async () => {
        if (files.length === 0) {
          return { label: `${suite} (skipped - 0 files)`, exitCode: 0, output: '' }
        }

        return await withSlotForFiles(files, metrics, () =>
          suite === 'core' ? withBundledWorkers(runFiles) : withTemporaryFiles(runFiles),
        )
      }

      return runReported(metrics, run, capture)
    })

    results.push(result)
  }

  if (!reportChecks(results)) {
    return false
  }

  const summary = results.map((result) => result.label).join(', ')

  await mkdir(join(root, '.cache'), { recursive: true })

  await writeFile(cachePath, `${JSON.stringify({ fingerprint, summary }, undefined, 2)}\n`)

  return true
}

if (import.meta.main) {
  const validation = new Validation('check:changed')

  await validation.run(() => main(validation))
}
