#!/usr/bin/env bun
import { resolve } from 'node:path'

import { reportChecks, runCheck, Validation } from '../captured-checks.ts'
import { git } from './git.ts'
import { testCommand, withBundledWorkers, withTemporaryFiles } from './run-tests.ts'
import { allSuites, selectTests } from './select-tests.ts'
import type { Suite } from './select-tests.ts'
import { runUnpassedTests } from './test-passes.ts'
import { runReported, TestRun } from './test-run.ts'
import { withSlotForFiles } from './test-slot.ts'

const root = resolve(import.meta.dirname, '../..')

type CheckChangedOptions = {
  readonly base: string | undefined
  readonly useCache: boolean
}

const parseCheckChangedArgs = (args: ReadonlyArray<string>): CheckChangedOptions => {
  let base: string | undefined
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

const resolveBaseRef = (requested: string | undefined): string | undefined => {
  if (requested !== undefined) {
    return requested
  }

  const mergeBase = Bun.spawnSync(['git', 'merge-base', 'HEAD', 'origin/next'], { cwd: root })

  return mergeBase.exitCode === 0 ? mergeBase.stdout.toString().trim() : undefined
}

const collectChangedFiles = (base: string): ReadonlyArray<string> => {
  const tracked = git(['diff', '--name-only', '--no-renames', '-z', base], root)
    .split('\0')
    .filter((line) => line !== '')

  const untracked = git(['ls-files', '--others', '--exclude-standard', '-z'], root)
    .split('\0')
    .filter((line) => line !== '')

  return [...new Set([...tracked, ...untracked])].toSorted()
}

const checkSuite = async (
  suite: Suite,
  files: ReadonlyArray<string>,
  useCache: boolean,
  metrics: TestRun,
) => {
  let result = { label: `${suite} (0 file(s) to run)`, exitCode: 0, output: '' }

  await runUnpassedTests(
    [{ suite, files }],
    metrics,
    async (pending) => {
      const runFiles = (extraEnv: Readonly<Record<string, string>>) =>
        runCheck(
          `${suite} (${String(pending.length)} file(s))`,
          testCommand(pending.map((file) => `./${file}`)),
          { cwd: root, env: { ...process.env, ...extraEnv }, metrics },
        )

      result = await withSlotForFiles(pending, metrics, () =>
        suite === 'core' ? withBundledWorkers(runFiles) : withTemporaryFiles(runFiles),
      )

      return result.exitCode
    },
    useCache ? undefined : 'fresh',
  )

  return result
}

const main = async (validation: Validation) => {
  const { base: requested, useCache } = parseCheckChangedArgs(process.argv.slice(2))
  const base = resolveBaseRef(requested)
  const changed = base === undefined ? undefined : collectChangedFiles(base)

  const selections = allSuites.map((suite) => ({
    suite,
    files: selectTests(suite, changed).files,
  }))

  const results = [
    await validation.stage('verify', (capture) =>
      runCheck('verify', ['bash', 'scripts/verify.sh'], {
        cwd: root,
        env: { ...process.env, ...(!useCache && { HARNESS_FRESH_CHECKS: '1' }) },
        capture,
      }),
    ),
  ]

  for (const { suite, files } of selections) {
    const metrics = new TestRun(suite)

    results.push(
      await validation.stage(suite, (capture) =>
        runReported(metrics, () => checkSuite(suite, files, useCache, metrics), capture),
      ),
    )
  }

  return reportChecks(results)
}

if (import.meta.main) {
  const validation = new Validation('check:changed')

  await validation.run(() => main(validation))
}
