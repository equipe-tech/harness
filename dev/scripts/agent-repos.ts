import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import { Schema } from 'effect'

const RepoName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/))

const Repo = Schema.Struct({
  name: RepoName,
  url: Schema.String.check(Schema.isMinLength(1)),
  ref: Schema.String.check(Schema.isMinLength(1)),
  commit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/)),
})

const Manifest = Schema.Struct({
  reposDir: Schema.String.check(Schema.isMinLength(1)),
  repos: Schema.NonEmptyArray(Repo),
})

export type AgentRepo = typeof Repo.Type

export type AgentReposManifest = typeof Manifest.Type

export const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(Manifest))

const git = (args: ReadonlyArray<string>, cwd: string) => {
  const result = spawnSync('git', [...args], { cwd, encoding: 'utf8' })

  return { ok: result.status === 0, out: result.stdout.trim(), err: result.stderr.trim() }
}

const gitOrFail = (args: ReadonlyArray<string>, cwd: string, name: string) => {
  const result = git(args, cwd)

  if (!result.ok) {
    throw new Error(`agent-repos: git ${args[0]} failed for ${name}: ${result.err}`)
  }

  return result.out
}

export const resolveReposDir = (root: string, reposDir: string) => {
  const resolved = resolve(root, reposDir)
  const fromRoot = relative(resolve(root), resolved)

  if (
    isAbsolute(reposDir) ||
    fromRoot === '' ||
    fromRoot === '..' ||
    fromRoot.startsWith(`..${sep}`)
  ) {
    throw new Error(`agent-repos: reposDir must stay inside the checkout: ${reposDir}`)
  }

  if (lstatSync(resolved, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`agent-repos: refusing to traverse symlink ${resolved}`)
  }

  return resolved
}

const pin = (target: string, repo: AgentRepo) => {
  gitOrFail(['fetch', '--depth', '1', 'origin', repo.commit], target, repo.name)

  gitOrFail(['checkout', '--quiet', '--detach', repo.commit], target, repo.name)
}

const clone = (target: string, reposDir: string, repo: AgentRepo) => {
  const staging = join(reposDir, `.staging-${repo.name}`)

  rmSync(staging, { recursive: true, force: true })

  try {
    gitOrFail(
      ['clone', '--quiet', '--no-checkout', '--filter=blob:none', '--', repo.url, staging],
      reposDir,
      repo.name,
    )

    pin(staging, repo)

    renameSync(staging, target)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }

  return 'cloned'
}

const update = (target: string, repo: AgentRepo) => {
  const origin = gitOrFail(['remote', 'get-url', 'origin'], target, repo.name)

  if (origin !== repo.url) {
    throw new Error(`agent-repos: ${repo.name} origin is ${origin}, expected ${repo.url}`)
  }

  if (gitOrFail(['status', '--porcelain'], target, repo.name) !== '') {
    throw new Error(`agent-repos: refusing to move dirty checkout ${repo.name}`)
  }

  if (git(['rev-parse', 'HEAD'], target).out === repo.commit) {
    return 'ready'
  }

  pin(target, repo)

  return 'updated'
}

export const syncManifest = (root: string, manifest: AgentReposManifest) => {
  const reposDir = resolveReposDir(root, manifest.reposDir)

  mkdirSync(reposDir, { recursive: true })

  return manifest.repos.map((repo) => {
    const target = join(reposDir, repo.name)

    if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`agent-repos: refusing to touch symlink ${target}`)
    }

    const state = existsSync(target) ? update(target, repo) : clone(target, reposDir, repo)

    return `${repo.name}:${state}`
  })
}

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '../..')
  const manifest = decodeManifest(readFileSync(join(root, 'repos.json'), 'utf8'))

  for (const line of syncManifest(root, manifest)) {
    console.log(line)
  }
}
