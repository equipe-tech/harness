import { dirname, join } from 'node:path'

import { CommitId } from '@harness/contracts/pull-request'
import type { PullRequest } from '@harness/contracts/pull-request'
import { Cache, Effect, FileSystem, Option, Schema } from 'effect'

import type { Candidate } from './completion-policy-facts.ts'
import { GitFailure } from './git-checkout.ts'
import { readGit, readGitOutput } from './git-read.ts'
import type { PullRequests } from './pull-requests.ts'
import type { ThreadExecution } from './thread-execution.ts'

const isCommit = Schema.is(CommitId)

const plainDirectory = Effect.fnUntraced(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem
  let directory = yield* fs.realPath(cwd)

  if (
    (yield* fs.stat(directory)).type !== 'Directory' ||
    (yield* fs.exists(join(directory, 'HEAD')))
  ) {
    return false
  }

  while (true) {
    if (yield* fs.exists(join(directory, '.git'))) {
      return false
    }

    if (directory === dirname(directory)) {
      return true
    }

    directory = dirname(directory)
  }
})

const filterKeys = ['config', '--null', '--name-only', '--get-regexp']

const withoutFilters = Effect.fnUntraced(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem
  const checkouts = new Set([yield* fs.realPath(cwd)])
  const keys = new Set<string>()

  for (const checkout of checkouts) {
    const args = [...filterKeys, String.raw`^filter\..*\.(clean|process)$`]
    const { code, stdout } = yield* readGit(checkout, args)

    if (code > 1) {
      return yield* new GitFailure({ args, output: `Exit code ${code}` })
    }

    for (const key of stdout.split('\0').filter(Boolean)) {
      if (key.includes('=')) {
        return yield* new GitFailure({ args, output: 'A filter name cannot be overridden' })
      }

      keys.add(key)
    }

    const entries = yield* readGitOutput(checkout, ['ls-files', '--stage', '-z', '--', ':/'])

    for (const entry of entries.split('\0').filter((line) => line.startsWith('160000 '))) {
      const nested = join(checkout, entry.slice(entry.indexOf('\t') + 1))

      if (yield* fs.exists(join(nested, '.git'))) {
        checkouts.add(yield* fs.realPath(nested))
      }
    }
  }

  return Array.from(keys, (key) => ['-c', `${key}=`]).flat()
})

const inspect = Effect.fnUntraced(function* ({ cwd, project }: Pick<Candidate, 'cwd' | 'project'>) {
  if (cwd === project && (yield* plainDirectory(cwd))) {
    return { cwd, branch: null, commit: null, unpublished: false }
  }

  const status = yield* readGitOutput(cwd, [
    '-c',
    'core.fsmonitor=false',
    ...(yield* withoutFilters(cwd)),
    'status',
    '--porcelain=v2',
    '--branch',
    '-z',
    '--untracked-files=all',
    '--ignore-submodules=none',
  ])

  const records = status.split('\0')

  const commit = records
    .find((line) => line.startsWith('# branch.oid '))
    ?.slice('# branch.oid '.length)

  const branch = records
    .find((line) => line.startsWith('# branch.head '))
    ?.slice('# branch.head '.length)

  if (
    !isCommit(commit) ||
    !branch ||
    branch === '(detached)' ||
    records.some((line) => line !== '' && !line.startsWith('# '))
  ) {
    return undefined
  }

  const unpublished = yield* readGitOutput(cwd, [
    'rev-list',
    '--max-count=1',
    commit,
    '--not',
    '--remotes',
  ])

  return { cwd, branch, commit, unpublished: unpublished !== '' }
})

export const quiet = (execution: ThreadExecution['Service'], { id }: Candidate) =>
  !execution.tail(id)?.uncommitted &&
  !execution.background?.exits.has(id) &&
  !execution.background
    ?.list(id)
    .some(({ status }) => status === 'running' || status === 'stopping')

export const checkoutChecks = Effect.fnUntraced(function* (
  pullRequests: PullRequests['Service'],
  now: number,
  capacity: number,
) {
  const cache = yield* Cache.make({ lookup: inspect, capacity, requireServicesAt: 'lookup' })

  return Effect.fnUntraced(function* (
    { id, cwd, project }: Candidate,
    snapshots: ReadonlyArray<PullRequest>,
  ) {
    const key = { cwd, project }
    const previous = yield* Cache.getSuccess(cache, key)

    if (Option.isSome(previous)) {
      if (!previous.value || !pullRequests.completionReady(id, previous.value, snapshots, now)) {
        return undefined
      }

      yield* Cache.invalidate(cache, key)
    }

    const checkout = yield* Cache.get(cache, key)

    return checkout && (() => pullRequests.completionReady(id, checkout, snapshots, now))
  })
})
