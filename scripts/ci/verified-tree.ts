#!/usr/bin/env bun
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { lstat, mkdir, readFile, readlink, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'

import { installedPackages } from './installed-packages.ts'
import { runReported, spawnMeasured, VerifyRun } from './test-run.ts'

const git = (args: ReadonlyArray<string>, cwd = process.cwd()) => {
  const result = Bun.spawnSync(['git', ...args], { cwd })

  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString().trim()}`)
  }

  return result.stdout.toString()
}

const listFiles = (root: string) => {
  const visible = ['ls-files', '--cached', '--others', '--exclude-standard', '-z']

  const ignoredSources = [
    'ls-files',
    '--others',
    '-z',
    ...['node_modules', 'dist', '*.tsbuildinfo', '.DS_Store'].flatMap((name) => ['-x', name]),
    '--',
    'apps',
    'packages',
    'scripts',
    'dev',
  ]

  const listed = [visible, ignoredSources].flatMap((args) => git(args, root).split('\0'))

  return [...new Set(listed)].filter((path) => path !== '').toSorted()
}

const readEntry = async (root: string, path: string) => {
  const absolute = join(root, path)

  const stats = await lstat(absolute).catch(() => undefined)

  if (stats === undefined) {
    return []
  }

  const content = stats.isSymbolicLink()
    ? ['link', await readlink(absolute)]
    : stats.isFile()
      ? [
          'file',
          createHash('sha256')
            .update(await readFile(absolute))
            .digest('hex'),
        ]
      : ['other', '']

  return [{ content: [path, ...content], changedAt: [path, stats.ino, stats.ctimeMs] }]
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

const takeSnapshot = async (command: ReadonlyArray<string>) => {
  const root = git(['rev-parse', '--show-toplevel']).trimEnd()

  const read = await Promise.all(listFiles(root).map((path) => readEntry(root, path)))

  const entries = read.flat()

  const key = digest([
    Bun.version,
    process.platform,
    process.arch,
    relative(root, process.cwd()),
    command,
    installedPackages(root),
    entries.map(({ content }) => content),
  ])

  return {
    record: join(root, '.cache/verified-trees', key),
    changes: digest(entries.map(({ changedAt }) => changedAt)),
  }
}

type Snapshot = Awaited<ReturnType<typeof takeSnapshot>>

const warn = (cause: unknown) => {
  console.warn(`Could not reuse or record this verification: ${String(cause)}`)

  return undefined
}

const recordPass = async (command: ReadonlyArray<string>, before: Snapshot) => {
  const after = await takeSnapshot(command)

  if (after.record === before.record && after.changes === before.changes) {
    await mkdir(dirname(before.record), { recursive: true })

    await writeFile(before.record, '')
  }
}

const run = async (command: ReadonlyArray<string>, metrics: VerifyRun) => {
  const { child, exited } = spawnMeasured(
    () => Bun.spawn([...command], { stdio: ['inherit', 'inherit', 'inherit'] }),
    metrics,
  )

  const interrupt = () => child.kill('SIGINT')
  const terminate = () => child.kill('SIGTERM')

  process.on('SIGINT', interrupt)

  process.on('SIGTERM', terminate)

  const exitCode = await exited

  process.off('SIGINT', interrupt)

  process.off('SIGTERM', terminate)

  return exitCode
}

const reuseDecision = (before: Snapshot | undefined) => {
  if (before === undefined) {
    return 'unavailable'
  }

  if (process.env.HARNESS_FRESH_CHECKS) {
    return 'fresh'
  }

  try {
    return statSync(before.record).isFile() ? 'hit' : 'unavailable'
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT'
      ? 'miss'
      : 'unavailable'
  }
}

const verify = async (command: ReadonlyArray<string>, metrics: VerifyRun) => {
  if (process.env.CI) {
    return await run(command, metrics)
  }

  const before = await takeSnapshot(command).catch(warn)

  metrics.reuse = reuseDecision(before)

  if (metrics.reuse === 'hit') {
    console.log('ok   these files already passed (HARNESS_FRESH_CHECKS=1 runs the checks again)')

    return 0
  }

  const exitCode = await run(command, metrics)

  if (before !== undefined) {
    await (exitCode === 0 ? recordPass(command, before) : rm(before.record, { force: true })).catch(
      warn,
    )
  }

  return exitCode
}

const metrics = new VerifyRun()

process.exitCode = await runReported(metrics, () => verify(process.argv.slice(2), metrics))
