#!/usr/bin/env bun
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readFile, readlink, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'

import { installedPackages } from './installed-packages.ts'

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

const hashFile = async (root: string, path: string) => {
  const absolute = join(root, path)

  const stats = await lstat(absolute).catch(() => undefined)

  if (stats === undefined) {
    return []
  }

  if (stats.isSymbolicLink()) {
    return [[path, 'link', await readlink(absolute)]]
  }

  return stats.isFile()
    ? [
        [
          path,
          'file',
          createHash('sha256')
            .update(await readFile(absolute))
            .digest('hex'),
        ],
      ]
    : [[path, 'other', '']]
}

const fingerprint = async (root: string, command: ReadonlyArray<string>) => {
  const files = await Promise.all(listFiles(root).map((path) => hashFile(root, path)))

  return createHash('sha256')
    .update(
      JSON.stringify([
        Bun.version,
        process.platform,
        process.arch,
        relative(root, process.cwd()),
        command,
        installedPackages(root),
        files.flat(),
      ]),
    )
    .digest('hex')
}

const locateRecord = async (command: ReadonlyArray<string>) => {
  const root = git(['rev-parse', '--show-toplevel']).trimEnd()

  return join(root, '.cache/verified-trees', await fingerprint(root, command))
}

const warn = (cause: unknown) => {
  console.warn(`Could not reuse or record this verification: ${String(cause)}`)

  return undefined
}

const recordPass = async (command: ReadonlyArray<string>, record: string) => {
  if ((await locateRecord(command)) === record) {
    await mkdir(join(record, '..'), { recursive: true })

    await writeFile(record, '')
  }
}

const run = async (command: ReadonlyArray<string>) => {
  const child = Bun.spawn([...command], { stdio: ['inherit', 'inherit', 'inherit'] })
  const interrupt = () => child.kill('SIGINT')
  const terminate = () => child.kill('SIGTERM')

  process.on('SIGINT', interrupt)

  process.on('SIGTERM', terminate)

  const exitCode = await child.exited

  process.off('SIGINT', interrupt)

  process.off('SIGTERM', terminate)

  return exitCode
}

const verify = async (command: ReadonlyArray<string>) => {
  if (process.env.CI || process.env.HARNESS_FRESH_CHECKS) {
    return await run(command)
  }

  const record = await locateRecord(command).catch(warn)

  if (record !== undefined && existsSync(record)) {
    console.log('ok   these files already passed (HARNESS_FRESH_CHECKS=1 runs the checks again)')

    return 0
  }

  const exitCode = await run(command)

  if (exitCode === 0 && record !== undefined) {
    await recordPass(command, record).catch(warn)
  }

  return exitCode
}

process.exitCode = await verify(process.argv.slice(2))
