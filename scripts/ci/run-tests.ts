#!/usr/bin/env bun
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { changedSince, selectTests } from './select-tests.ts'
import type { Suite } from './select-tests.ts'
import { assignShards, readDurations } from './shards.ts'

const root = resolve(import.meta.dirname, '../..')
const agentLoop = join(root, 'packages/agent-loop/src')

export const withBundledWorkers = async <A>(
  run: (workerEnv: Readonly<Record<string, string>>) => Promise<A>,
): Promise<A> => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-test-workers-'))

  try {
    const [databaseBuild, cellBuild] = await Promise.all([
      Bun.build({
        entrypoints: [join(agentLoop, 'database-worker.ts')],
        outdir: directory,
        target: 'bun',
        minify: { syntax: true, whitespace: true },
        naming: 'database-worker.js',
      }),
      Bun.build({
        entrypoints: [join(agentLoop, 'cell-worker.ts')],
        outdir: directory,
        target: 'bun',
        minify: { syntax: true, whitespace: true },
        naming: 'cell-worker.js',
      }),
    ])

    if (!databaseBuild.success || !cellBuild.success) {
      for (const log of [...databaseBuild.logs, ...cellBuild.logs]) {
        console.error(log)
      }

      throw new Error('Could not bundle test workers.')
    }

    return await run({
      HARNESS_TEST_DATABASE_WORKER: Bun.pathToFileURL(join(directory, 'database-worker.js')).href,
      HARNESS_TEST_CELL_WORKER: Bun.pathToFileURL(join(directory, 'cell-worker.js')).href,
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const isSuite = (value: string | undefined): value is Suite =>
  value === 'core' || value === 'browser'

export const testCommand = (args: ReadonlyArray<string>) => [
  process.execPath,
  'test',
  '--parallel',
  '--isolate=modules',
  '--randomize',
  ...args,
]

const spawnTests = (args: ReadonlyArray<string>, extraEnv: Readonly<Record<string, string>>) =>
  Bun.spawn(testCommand(args), {
    cwd: root,
    env: { ...process.env, ...extraEnv },
    stdio: ['inherit', 'inherit', 'inherit'],
  }).exited

const runSuite = async (suite: Suite, index = '1', total = '1'): Promise<number> => {
  const base = process.env.SELECT_BASE_SHA

  const selection = selectTests(
    suite,
    base === undefined || base === '' ? undefined : changedSince(base),
  )

  const files = assignShards(selection.files, await readDurations(), Number(total))[
    Number(index) - 1
  ]

  if (files === undefined) {
    throw new Error(`Shard ${index} is outside 1..${total}`)
  }

  const output = join(root, 'test-results', `${suite}-${index}`)
  const report = join(output, 'report.xml')

  await mkdir(output, { recursive: true })

  await rm(report, { force: true })

  await writeFile(
    join(output, 'selection.txt'),
    selection.files.map((file) => `${file}\n`).join(''),
  )

  console.log(`${suite}: ${selection.mode}, ${selection.reason}`)

  console.log(
    `Shard ${index}/${total} runs ${String(files.length)} of ${String(selection.files.length)} file(s).`,
  )

  if (files.length === 0) {
    return 0
  }

  const runFiles = (extraEnv: Readonly<Record<string, string>>) =>
    spawnTests(
      ['--reporter=junit', `--reporter-outfile=${report}`, ...files.map((file) => `./${file}`)],
      extraEnv,
    )

  return suite === 'browser' ? runFiles({}) : withBundledWorkers(runFiles)
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const [first, index, total] = args

  process.exitCode = isSuite(first)
    ? await runSuite(first, index, total)
    : await withBundledWorkers((extraEnv) => spawnTests(args, extraEnv))
}
