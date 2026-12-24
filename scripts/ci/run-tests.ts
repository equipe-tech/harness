#!/usr/bin/env bun
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { availableParallelism } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { changedSince, selectTests } from './select-tests.ts'
import type { Suite } from './select-tests.ts'
import { assignShards, durationsPath, parseDurations, parsePlan } from './shards.ts'
import { withTestSlot } from './test-slot.ts'

const root = resolve(import.meta.dirname, '../..')
const agentLoop = join(root, 'packages/agent-loop/src')

type Run<A> = (env: Readonly<Record<string, string>>) => Promise<A>

export const withTemporaryFiles = async <A>(
  run: (env: { readonly TMPDIR: string }) => Promise<A>,
): Promise<A> => {
  const directory = await mkdtemp('/tmp/harness-test-')

  try {
    return await run({ TMPDIR: directory })
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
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

const plannedShardFiles = async (planPath: string, index: string) => {
  const files = parsePlan(await Bun.file(planPath).text()).get(index)

  if (files === undefined || files.length === 0) {
    throw new Error(`No files planned for shard ${index}`)
  }

  return files
}

const plannedSelectionFiles = async (planPath: string, suite: Suite) => {
  const planFile = Bun.file(join(dirname(planPath), 'plan.json'))

  if (!(await planFile.exists())) {
    return undefined
  }

  return parsePlan(await planFile.text()).get(suite)
}

const readDurations = async () => {
  const file = Bun.file(durationsPath)

  return (await file.exists()) ? parseDurations(await file.text()) : new Map<string, number>()
}

const runSuite = async (
  suite: Suite,
  index = '1',
  total = '1',
  planPath?: string,
): Promise<number> => {
  const planned = planPath === undefined ? undefined : await plannedSelectionFiles(planPath, suite)

  const base = process.env.SELECT_BASE_SHA

  const selection =
    planned === undefined
      ? selectTests(suite, base === undefined || base === '' ? undefined : changedSince(base))
      : { mode: 'planned', reason: 'from plan.json', files: planned }

  const files =
    planPath === undefined
      ? (assignShards(selection.files, await readDurations(), Number(total))[Number(index) - 1] ??
        [])
      : await plannedShardFiles(planPath, index)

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

  const runCommand = async (extraEnv: Readonly<Record<string, string>>) => {
    const child = Bun.spawn(
      [
        process.execPath,
        'test',
        '--parallel',
        '--isolate=modules',
        '--randomize',
        '--reporter=junit',
        `--reporter-outfile=${report}`,
        ...files.map((file) => `./${file}`),
      ],
      {
        cwd: root,
        env: { ...process.env, ...extraEnv },
        stdio: ['inherit', 'inherit', 'inherit'],
      },
    )

    return await child.exited
  }

  const runFiles = () =>
    suite === 'browser' ? withTemporaryFiles(runCommand) : withBundledWorkers(runCommand)

  return files.length > availableParallelism() ? withTestSlot(runFiles) : runFiles()
}

const runDirect = (args: ReadonlyArray<string>): Promise<number> =>
  withBundledWorkers(async (workerEnv) => {
    const child = Bun.spawn(
      [process.execPath, 'test', '--parallel', '--isolate=modules', '--randomize', ...args],
      {
        cwd: root,
        env: { ...process.env, ...workerEnv },
        stdio: ['inherit', 'inherit', 'inherit'],
      },
    )

    return await child.exited
  })

if (import.meta.main) {
  const args = process.argv.slice(2)
  const [first, index, total, planPath] = args

  process.exitCode = isSuite(first)
    ? await runSuite(first, index, total, planPath)
    : await (args.some((arg) => arg.includes('.test.'))
        ? runDirect(args)
        : withTestSlot(() => runDirect(args)))
}
