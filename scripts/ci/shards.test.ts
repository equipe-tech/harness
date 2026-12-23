import { beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { assignShards, chooseShardCount, parseDurations, parsePlan } from './shards.ts'

test('assigns the slowest files to the least loaded shards deterministically', () => {
  const durations = parseDurations(
    JSON.stringify({
      'a.test.ts': 10_000,
      'b.test.ts': 7000,
      'c.test.ts': 5000,
      'd.test.ts': 3000,
    }),
  )

  expect(assignShards(['d.test.ts', 'b.test.ts', 'a.test.ts', 'c.test.ts'], durations, 2)).toEqual([
    ['a.test.ts', 'd.test.ts'],
    ['b.test.ts', 'c.test.ts'],
  ])
})

test('gives every planned shard a file even when recorded durations are zero', () => {
  const durations = parseDurations(
    JSON.stringify({
      'slow.test.ts': 50_000,
      'zero-1.test.ts': 0,
      'zero-2.test.ts': 0,
    }),
  )

  expect(assignShards(['zero-2.test.ts', 'slow.test.ts', 'zero-1.test.ts'], durations, 3)).toEqual([
    ['slow.test.ts'],
    ['zero-1.test.ts'],
    ['zero-2.test.ts'],
  ])
})

test('sizes shard counts from estimated total duration and caps by file count', () => {
  const durations = parseDurations(
    JSON.stringify({
      'fast.test.ts': 1000,
      'slow-1.test.ts': 25_000,
      'slow-2.test.ts': 25_000,
    }),
  )

  expect(chooseShardCount([], durations, 4, 20_000)).toBe(0)
  expect(chooseShardCount(['fast.test.ts'], durations, 4, 20_000)).toBe(1)
  expect(chooseShardCount(['slow-1.test.ts', 'slow-2.test.ts'], durations, 4, 20_000)).toBe(2)
  expect(parsePlan('{"core":["a.test.ts"],"browser":[]}').get('core')).toEqual(['a.test.ts'])
})

describe('shards prove', () => {
  let missing = { exitCode: -1, stderr: '' }
  let complete = { exitCode: -1, stdout: '' }
  let missingPlan = { exitCode: -1, stderr: '' }

  beforeAll(async () => {
    const directory = await mkdtemp(join(tmpdir(), 'harness-shards-'))

    try {
      const planDir = join(directory, 'tests-plan', 'plan')
      const shardDir = join(directory, 'tests-core-1', 'core-1')

      await Promise.all([mkdir(planDir, { recursive: true }), mkdir(shardDir, { recursive: true })])

      await writeFile(
        join(planDir, 'plan.json'),
        JSON.stringify({ core: ['a.test.ts', 'b.test.ts'], browser: [] }),
      )

      await writeFile(join(shardDir, 'selection.txt'), 'a.test.ts\nb.test.ts\n')

      await writeFile(
        join(shardDir, 'report.xml'),
        '<testsuites><testsuite file="a.test.ts" time="1.2"><testcase file="a.test.ts" /></testsuite></testsuites>',
      )

      const missingRun = Bun.spawnSync([
        process.execPath,
        'scripts/ci/shards.ts',
        'prove',
        directory,
      ])

      missing = { exitCode: missingRun.exitCode ?? -1, stderr: missingRun.stderr.toString() }

      await writeFile(
        join(shardDir, 'report.xml'),
        '<testsuites><testsuite file="a.test.ts" time="1.2"><testcase file="a.test.ts" /></testsuite><testsuite file="b.test.ts" time="0.5"><testcase file="b.test.ts" /></testsuite></testsuites>',
      )

      const completeRun = Bun.spawnSync([
        process.execPath,
        'scripts/ci/shards.ts',
        'prove',
        directory,
      ])

      complete = { exitCode: completeRun.exitCode ?? -1, stdout: completeRun.stdout.toString() }

      await rm(planDir, { recursive: true, force: true })

      const noPlanRun = Bun.spawnSync([
        process.execPath,
        'scripts/ci/shards.ts',
        'prove',
        directory,
      ])

      missingPlan = { exitCode: noPlanRun.exitCode ?? -1, stderr: noPlanRun.stderr.toString() }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test('proves complete shard coverage and rejects missing planned files or missing plan', () => {
    expect(missing.exitCode).toBe(1)
    expect(missing.stderr).toContain('core: no shard ran b.test.ts')
    expect(complete.exitCode).toBe(0)
    expect(complete.stdout).toContain('core: every one of the 2 selected files ran')
    expect(complete.stdout).toContain('browser: 0 selected files (skipped)')
    expect(missingPlan.exitCode).toBe(1)
    expect(missingPlan.stderr).toContain('No plan artifact')
  })
})
