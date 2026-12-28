#!/usr/bin/env bun
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { allSuites, changedSince, selectTests } from './select-tests.ts'
import type { Suite } from './select-tests.ts'
import { assignShards, readDurations } from './shards.ts'
import { runUnpassedTests } from './test-passes.ts'
import { runReported, spawnMeasured, TestRun } from './test-run.ts'
import { withSlotForFiles, withTestSlot } from './test-slot.ts'

const root = resolve(import.meta.dirname, '../..')
const agentLoop = join(root, 'packages/agent-loop/src')

type Run<A> = (env: Readonly<Record<string, string>>) => Promise<A>

const temporaryRoot = process.platform === 'darwin' ? '/tmp' : tmpdir()

const outliveInterrupt = () => {
  console.error('Interrupted. Removing temporary test files.')
}

export const withTemporaryFiles = async <A>(
  run: (env: { readonly TMPDIR: string }) => Promise<A>,
): Promise<A> => {
  const directory = await mkdtemp(join(temporaryRoot, 'harness-test-'))

  process.on('SIGINT', outliveInterrupt)

  try {
    return await run({ TMPDIR: directory })
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(
      (error: unknown) => {
        console.error(`Could not remove ${directory}.`, error)
      },
    )

    process.off('SIGINT', outliveInterrupt)
  }
}

export const withBundledWorkers = <A>(run: Run<A>): Promise<A> =>
  withTemporaryFiles(async (env) => {
    const directory = env.TMPDIR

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
      ...env,
      HARNESS_TEST_DATABASE_WORKER: Bun.pathToFileURL(join(directory, 'database-worker.js')).href,
      HARNESS_TEST_CELL_WORKER: Bun.pathToFileURL(join(directory, 'cell-worker.js')).href,
    })
  })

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

const spawnTests = (
  metrics: TestRun,
  args: ReadonlyArray<string>,
  extraEnv: Readonly<Record<string, string>>,
) => {
  const command = testCommand(args)
  const env = { ...process.env, ...extraEnv, HARNESS_TEST_TMPDIR: extraEnv.TMPDIR }

  return spawnMeasured(
    () =>
      Bun.spawn(command, {
        cwd: root,
        env,
        stdio: ['inherit', 'inherit', 'inherit'],
      }),
    metrics,
  ).exited
}

const runSuite = async (
  metrics: TestRun,
  suite: Suite,
  shard?: string,
  total = '1',
): Promise<number> => {
  const index = shard ?? '1'
  const base = process.env.SELECT_BASE_SHA

  const selection = selectTests(
    suite,
    base === undefined || base === '' ? undefined : changedSince(base),
  )

  const assigned = assignShards(selection.files, await readDurations(), Number(total))[
    Number(index) - 1
  ]

  if (assigned === undefined) {
    throw new Error(`Shard ${index} is outside 1..${total}`)
  }

  const output = join(root, 'test-results', `${suite}-${index}`)
  const report = join(output, 'report.xml')

  const prepareOutput = async (reported: ReadonlyArray<string>) => {
    await mkdir(output, { recursive: true })

    await rm(report, { force: true })

    await writeFile(join(output, 'selection.txt'), reported.map((file) => `${file}\n`).join(''))
  }

  console.log(`${suite}: ${selection.mode}, ${selection.reason}`)

  console.log(
    `Shard ${index}/${total} has ${String(assigned.length)} of ${String(selection.files.length)} file(s).`,
  )

  if (assigned.length === 0) {
    metrics.bypass(shard === undefined ? 'empty' : 'shard', 0)

    await prepareOutput(selection.files)

    return 0
  }

  const runAndReport = (files: ReadonlyArray<string>, reported: ReadonlyArray<string>) => {
    const runFiles = (extraEnv: Readonly<Record<string, string>>) =>
      spawnTests(
        metrics,
        ['--reporter=junit', `--reporter-outfile=${report}`, ...files.map((file) => `./${file}`)],
        extraEnv,
      )

    return withSlotForFiles(files, metrics, async () => {
      await prepareOutput(reported)

      return await (suite === 'browser'
        ? withTemporaryFiles(runFiles)
        : withBundledWorkers(runFiles))
    })
  }

  if (shard !== undefined) {
    metrics.bypass('shard', assigned.length)

    return await runAndReport(assigned, selection.files)
  }

  let ran = false

  const exitCode = await runUnpassedTests([{ suite, files: assigned }], metrics, (files) => {
    ran = true

    return runAndReport(files, files)
  })

  if (!ran) {
    await prepareOutput([])
  }

  return exitCode
}

const runDirect = (metrics: TestRun, args: ReadonlyArray<string>) =>
  withBundledWorkers((extraEnv) => spawnTests(metrics, args, extraEnv))

const bunTestFiles = ['*{.,_}{test,spec}', '.*{.,_}{test,spec}', '.test', '.spec'].map(
  (name) => new Bun.Glob(`**/${name}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}`),
)

const hasUnselectedTests = (selected: ReadonlySet<string>) =>
  bunTestFiles
    .flatMap((glob) => [...glob.scanSync({ cwd: root })])
    .some((path) => !/(?:^repos|(?:^|\/)node_modules)\//u.test(path) && !selected.has(path))

const runAll = async (metrics: TestRun): Promise<number> => {
  const suites = allSuites.map((suite) => ({ suite, files: selectTests(suite, undefined).files }))
  const selected = new Set(suites.flatMap(({ files }) => files))

  if (hasUnselectedTests(selected)) {
    return await runUnpassedTests(
      suites,
      metrics,
      () => withTestSlot(metrics, () => runDirect(metrics, [])),
      'discovery',
    )
  }

  return await runUnpassedTests(suites, metrics, (files) =>
    withSlotForFiles(files, metrics, () =>
      runDirect(
        metrics,
        files.map((file) => `./${file}`),
      ),
    ),
  )
}

const namesFiles = (args: ReadonlyArray<string>) =>
  parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: false,
    options: {
      'coverage-dir': { type: 'string' },
      'coverage-reporter': { type: 'string' },
      'max-concurrency': { type: 'string' },
      preload: { type: 'string', short: 'r' },
      reporter: { type: 'string' },
      'reporter-outfile': { type: 'string' },
      'rerun-each': { type: 'string' },
      seed: { type: 'string' },
      'test-name-pattern': { type: 'string', short: 't' },
      timeout: { type: 'string' },
    },
  }).positionals.length > 0

if (import.meta.main) {
  const args = process.argv.slice(2)
  const [first, index, total] = args
  const metrics = new TestRun(isSuite(first) ? first : args.length === 0 ? 'all' : 'direct')

  process.exitCode = await runReported(metrics, async () => {
    if (isSuite(first)) {
      return await runSuite(metrics, first, index, total)
    }

    if (args.length === 0) {
      return await runAll(metrics)
    }

    metrics.bypass('arguments', null)

    return await (namesFiles(args)
      ? runDirect(metrics, args)
      : withTestSlot(metrics, () => runDirect(metrics, args)))
  })
}
