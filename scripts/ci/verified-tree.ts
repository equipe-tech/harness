#!/usr/bin/env bun
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const git = (args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) => {
  const result = Bun.spawnSync(['git', ...args], { env: { ...process.env, ...env } })

  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString().trim()}`)
  }

  return result.stdout.toString().trim()
}

const writeWorkingTree = async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'harness-verified-tree-'))

  try {
    const index = resolve(git(['rev-parse', '--git-path', 'index']))
    const objects = join(scratch, 'objects')

    await mkdir(objects)

    if (existsSync(index)) {
      await cp(index, join(scratch, 'index'), { preserveTimestamps: true })
    }

    const env = {
      GIT_INDEX_FILE: join(scratch, 'index'),
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: resolve(git(['rev-parse', '--git-path', 'objects'])),
    }

    git(['add', '--all', ':/'], env)

    return git(['write-tree'], env)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

const installedPackages = async (root: string) => {
  const store = join(root, 'node_modules/.bun')

  return existsSync(store) ? (await readdir(store)).toSorted() : []
}

const fingerprint = async (root: string, command: ReadonlyArray<string>) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        Bun.version,
        process.platform,
        process.arch,
        command,
        await installedPackages(root),
        await writeWorkingTree(),
      ]),
    )
    .digest('hex')

const run = async (command: ReadonlyArray<string>) => {
  const child = Bun.spawn([...command], { stdio: ['inherit', 'inherit', 'inherit'] })

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => child.kill(signal))
  }

  return await child.exited
}

const verify = async (command: ReadonlyArray<string>) => {
  if (process.env.CI || process.env.HARNESS_FRESH_CHECKS) {
    return await run(command)
  }

  const root = git(['rev-parse', '--show-toplevel'])
  const directory = join(root, '.cache/verified-trees')

  const before = await fingerprint(root, command)

  if (existsSync(join(directory, before))) {
    console.log('ok   these files already passed (HARNESS_FRESH_CHECKS=1 runs the checks again)')

    return 0
  }

  const exitCode = await run(command)

  if (exitCode === 0 && (await fingerprint(root, command)) === before) {
    await mkdir(directory, { recursive: true })

    await writeFile(join(directory, before), '')
  }

  return exitCode
}

process.exitCode = await verify(process.argv.slice(2))
