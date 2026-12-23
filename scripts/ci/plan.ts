#!/usr/bin/env bun
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { allSuites, changedSince, selectTests } from './select-tests.ts'
import type { Selection, Suite } from './select-tests.ts'
import { assignShards, chooseShardCount, durationsPath, parseDurations } from './shards.ts'
import type { Durations } from './shards.ts'

const root = join(import.meta.dirname, '../..')

const suiteShardLimits = {
  core: { maxShards: 4, targetShardMs: 30_000 },
  browser: { maxShards: 2, targetShardMs: 25_000 },
} as const

type PlannedSuite = {
  readonly suite: Suite
  readonly mode: Selection['mode']
  readonly reason: string
  readonly files: ReadonlyArray<string>
  readonly run: boolean
  readonly shardCount: number
  readonly shards: ReadonlyArray<number>
}

type ValidationPlan = {
  readonly core: PlannedSuite
  readonly browser: PlannedSuite
}

const planSuite = (suite: Suite, selection: Selection, durations: Durations): PlannedSuite => {
  const limits = suiteShardLimits[suite]
  const run = selection.files.length > 0

  const shardCount = !run
    ? 0
    : selection.mode === 'all'
      ? limits.maxShards
      : chooseShardCount(selection.files, durations, limits.maxShards, limits.targetShardMs)

  const shards = shardCount > 0 ? Array.from({ length: shardCount }, (_, index) => index + 1) : [1]

  return {
    suite,
    mode: selection.mode,
    reason: selection.reason,
    files: selection.files,
    run,
    shardCount,
    shards,
  }
}

const planValidation = (
  changed: ReadonlyArray<string> | undefined,
  durations: Durations,
): ValidationPlan => ({
  core: planSuite('core', selectTests('core', changed), durations),
  browser: planSuite('browser', selectTests('browser', changed), durations),
})

const formatGithubOutputs = (plan: ValidationPlan): string =>
  [
    `core_run=${String(plan.core.run)}`,
    `core_shards=${JSON.stringify(plan.core.shards)}`,
    `browser_run=${String(plan.browser.run)}`,
    `browser_shards=${JSON.stringify(plan.browser.shards)}`,
  ]
    .map((line) => `${line}\n`)
    .join('')

const formatPlanSummary = (plan: ValidationPlan): string =>
  allSuites
    .map((suite) => {
      const entry = plan[suite]

      const status = entry.run
        ? `${String(entry.files.length)} file(s), ${String(entry.shardCount)} shard(s)`
        : 'skipped (0 files)'

      return `- ${suite}: ${entry.mode} - ${status} - ${entry.reason}\n`
    })
    .join('')

const readDurations = async (): Promise<Durations> => {
  const file = Bun.file(durationsPath)

  return (await file.exists()) ? parseDurations(await file.text()) : new Map()
}

const main = async () => {
  const base = process.env.SELECT_BASE_SHA
  const changed = base === undefined || base === '' ? undefined : changedSince(base)

  const durations = await readDurations()

  const plan = planValidation(changed, durations)
  const outputDirectory = join(root, 'test-results', 'plan')

  await mkdir(outputDirectory, { recursive: true })

  await writeFile(
    join(outputDirectory, 'plan.json'),
    `${JSON.stringify({ core: plan.core.files, browser: plan.browser.files }, undefined, 2)}\n`,
  )

  for (const suite of allSuites) {
    const entry = plan[suite]
    const assignments = assignShards(entry.files, durations, entry.shards.length)

    await writeFile(
      join(outputDirectory, `${suite}-shards.json`),
      JSON.stringify(Object.fromEntries(assignments.map((files, index) => [index + 1, files]))),
    )
  }

  const summary = formatPlanSummary(plan)

  process.stdout.write(summary)

  if (process.env.GITHUB_OUTPUT !== undefined) {
    await appendFile(process.env.GITHUB_OUTPUT, formatGithubOutputs(plan))
  }

  if (process.env.GITHUB_STEP_SUMMARY !== undefined) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, summary)
  }
}

if (import.meta.main) {
  await main()
}
