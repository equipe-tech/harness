import { Effect } from 'effect'

import type { GitRefs } from './checkout-refs.ts'
import { readGit, readGitOutput } from './git-read.ts'
import type { PullRequestSync } from './pull-request-sync.ts'
import type { ThreadCheckout } from './thread-checkouts.ts'

export const listedFiles = 300
export const untrackedPatches = 50

export const untrackedSlots = (tracked: number) => Math.max(0, listedFiles - tracked)

export const trackedArguments = ['--diff-filter=ACDMRT', '--find-renames', '--raw']

export type RawFile = {
  readonly record: string
  readonly status: string
  readonly from: string
  readonly path: string
}

export const rawFiles = (listed: string) => {
  const records = listed.split('\0')
  const files: Array<RawFile> = []

  for (let index = 0; index + 1 < records.length;) {
    const [record = '', from = '', to = ''] = records.slice(index, index + 3)
    const status = record.split(' ')[4]?.[0] ?? ''
    const moved = status === 'R' || status === 'C'

    files.push({ record, status, from, path: moved ? to : from })

    index += moved ? 3 : 2
  }

  return files
}

export const comparisonOf = ({ head }: ThreadCheckout, { repositories }: PullRequestSync) => ({
  remote: head?.remote ?? null,
  observedDefault: head?.repository ? repositories.find(head.repository)?.defaultBranch : undefined,
})

export type Comparison = ReturnType<typeof comparisonOf>

export const emptyTree = (cwd: string) =>
  readGitOutput(cwd, ['hash-object', '-t', 'tree', '/dev/null']).pipe(
    Effect.map((output) => output.trim()),
  )

export const diffBase = (
  cwd: string,
  refs: GitRefs,
  { remote, observedDefault }: Comparison,
  head?: string,
) =>
  Effect.gen(function* () {
    const name = remote ?? 'origin'
    const branch = refs.defaults.get(name) ?? observedDefault

    if (branch !== undefined) {
      for (const candidate of [`refs/remotes/${name}/${branch}`, `refs/heads/${branch}`]) {
        const { code, stdout } = yield* readGit(cwd, ['merge-base', candidate, head ?? 'HEAD'])

        if (code === 0) {
          return { base: branch, commit: stdout.trim() }
        }
      }
    }

    if (head !== undefined) {
      return { base: 'HEAD', commit: head }
    }

    const current = yield* readGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])

    return {
      base: 'HEAD',
      commit: current.code === 0 ? current.stdout.trim() : yield* emptyTree(cwd),
    }
  })

export const checkoutRoot = (cwd: string) =>
  readGitOutput(cwd, ['rev-parse', '--show-toplevel']).pipe(
    Effect.map((path) => path.replace(/\n$/u, '')),
  )

export const untrackedPaths = (root: string, encoding: 'latin1' | 'utf8' = 'utf8') =>
  readGitOutput(root, ['ls-files', '--others', '--exclude-standard', '-z'], encoding).pipe(
    Effect.map((listed) => listed.split('\0').filter((path) => path !== '')),
  )
