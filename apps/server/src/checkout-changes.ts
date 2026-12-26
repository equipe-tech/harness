import type { CheckoutChanges } from '@harness/contracts/pull-request'
import { Effect } from 'effect'

import { checkoutDiffRevision } from './checkout-diff-revision.ts'
import { emptyTree } from './checkout-diff-source.ts'
import type { Comparison } from './checkout-diff-source.ts'
import type { GitRefs } from './checkout-refs.ts'
import { branchHead, readGitRefs, readGitRemotes } from './checkout-refs.ts'
import { readGit, readGitOutput } from './git-read.ts'
import { jsonDigest } from './json-digest.ts'

const listedFiles = 200

type ChangedFile = CheckoutChanges['files'][number]

export type CheckoutRead = CheckoutChanges & {
  readonly commit: string | null
  readonly diffRevision?: string
}

const changed = (path: string, staged: string): ChangedFile => ({
  path,
  state: staged.includes('A') ? 'Added' : staged.includes('D') ? 'Deleted' : 'Modified',
})

const pathAfter = (record: string, fields: number) => record.split(' ').slice(fields).join(' ')

const changedFile = (record: string): ChangedFile | undefined => {
  const staged = record.slice(2, 4)

  switch (record.slice(0, 2)) {
    case '1 ':
      return changed(pathAfter(record, 8), staged)
    case '2 ':
      return { path: pathAfter(record, 9), state: staged.includes('R') ? 'Renamed' : 'Added' }
    case 'u ':
      return { path: pathAfter(record, 10), state: 'Conflicted' }
    case '? ':
      return { path: record.slice(2), state: 'Untracked' }
    default:
      return undefined
  }
}

export const header = (records: ReadonlyArray<string>, name: string, absent: string) => {
  const prefix = `# ${name} `
  const value = records.find((record) => record.startsWith(prefix))?.slice(prefix.length)

  return value === undefined || value === absent ? null : value
}

const parseStatus = (output: string) => {
  const records = output.split('\0')
  const files: Array<ChangedFile> = []
  const worktree: Array<string> = []

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] ?? ''
    const file = changedFile(record)

    if (file !== undefined) {
      files.push(file)

      if (file.state !== 'Untracked' && record[3] !== '.' && record[3] !== 'D') {
        worktree.push(file.path)
      }
    }

    if (record.startsWith('2 ')) {
      index += 1
    }
  }

  return {
    commit: header(records, 'branch.oid', '(initial)'),
    branch: header(records, 'branch.head', '(detached)'),
    files,
    worktree,
  }
}

const countLines = (numstat: string) => {
  let additions = 0
  let deletions = 0

  for (const record of numstat.split('\0')) {
    const counts = /^(\d+)\t(\d+)\t/u.exec(record)

    additions += Number(counts?.[1] ?? 0)

    deletions += Number(counts?.[2] ?? 0)
  }

  return { additions, deletions }
}

const unsentCommits = (cwd: string, head: string, branch: string, remotes: ReadonlyArray<string>) =>
  readGitOutput(cwd, [
    'rev-list',
    '--count',
    head,
    '--not',
    ...remotes.map((remote) => `--exclude=${remote}/${branch}`),
    '--remotes',
  ]).pipe(Effect.map((output) => Number(output.trim())))

const publication = (
  cwd: string,
  branch: string | null,
  head: string | null,
  refs: GitRefs | undefined,
) =>
  Effect.gen(function* () {
    const unpublished = { published: false, ahead: 0, behind: 0 }

    if (branch === null || head === null || refs === undefined) {
      return unpublished
    }

    const remotes = yield* readGitRemotes(cwd)

    const { remoteRef, headBranch } = branchHead(branch, refs, remotes, () => undefined)

    if (remoteRef === null) {
      return refs.tracking.size === 0
        ? unpublished
        : {
            ...unpublished,
            ahead: yield* unsentCommits(cwd, head, headBranch, [...remotes.keys()]),
          }
    }

    const counts = yield* readGitOutput(cwd, [
      'rev-list',
      '--left-right',
      '--count',
      `${remoteRef}...${head}`,
    ])

    const [behind = 0, ahead = 0] = counts.trim().split('\t').map(Number)

    return { published: true, ahead, behind }
  })

export const readCheckoutChanges = (cwd: string, comparison?: Comparison) =>
  Effect.gen(function* () {
    const output = yield* readGitOutput(cwd, ['status', '--porcelain=v2', '--branch', '-z'])
    const status = parseStatus(output)
    const base = status.commit ?? (yield* emptyTree(cwd))
    const numstat = yield* readGit(cwd, ['diff', '--numstat', '-z', base, '--'])

    const refs =
      comparison || (status.branch && status.commit) ? yield* readGitRefs(cwd) : undefined

    return {
      commit: status.commit,
      files: status.files.slice(0, listedFiles),
      total: status.files.length,
      ...countLines(numstat.stdout),
      ...(yield* publication(cwd, status.branch, status.commit, refs)),
      ...(comparison &&
        refs && {
          diffRevision: yield* checkoutDiffRevision(
            cwd,
            refs,
            comparison,
            base,
            output,
            status.worktree,
          ).pipe(Effect.orElseSucceed(() => jsonDigest([output, numstat.stdout]))),
        }),
    } satisfies CheckoutRead
  }).pipe(Effect.orElseSucceed(() => null))
