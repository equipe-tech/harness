import { join } from 'node:path'

import { Effect } from 'effect'
import type { FileSystem } from 'effect'

import type { BranchOwnership } from './automatic-branch.ts'
import {
  fileError,
  isBranch,
  isOid,
  localGit,
  metadata,
  pathInfo,
  reflog,
} from './checkout-repair-path.ts'
import type { linkedHead } from './checkout-repair-path.ts'

type Current = Effect.Success<ReturnType<typeof linkedHead>>

type Saved = Pick<BranchOwnership, 'project' | 'head'> & { readonly branch: string | null }

const directCommit = (line: string) => {
  const [ref, head, type, target] = line.split('\0')

  return ref && isOid(head) && type === 'commit' && target === '' ? [{ ref, head }] : []
}

const validHistory = (log: string, ownership: BranchOwnership, tip: string) => {
  const [first, ...updates] = log.trimEnd().split('\n')
  const { head, token } = ownership
  const empty = '0'.repeat(head.length)

  if (!first?.startsWith(`${empty} ${head} `) || !first.endsWith(`\t${token}`)) {
    return false
  }

  let previous = head

  for (const update of updates) {
    const [from, to] = update.split(' ', 3)

    if (from !== previous || !isOid(to) || to === empty || update.includes('\tBranch: copied ')) {
      return false
    }

    previous = to
  }

  return previous === tip
}

const originalBranch = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  common: string,
  ownership: BranchOwnership,
  tip: string,
) {
  const { branch, head } = ownership
  const log = yield* reflog(fs, join(common, 'logs', 'refs', 'heads', branch))

  return isOid(head) && log !== null && validHistory(log, ownership, tip)
})

const continuous = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  common: string,
  ownership: BranchOwnership,
  saved: string,
  tip: string,
) {
  if (!(yield* originalBranch(fs, common, ownership, tip))) {
    return false
  }

  for (const base of new Set([ownership.head, saved])) {
    if (
      base !== tip &&
      !(yield* Effect.isSuccess(
        localGit(ownership.project, ['merge-base', '--is-ancestor', base, tip]),
      ))
    ) {
      return false
    }
  }

  return true
})

const verifiedCommit = (project: string, head: string) =>
  isOid(head)
    ? localGit(project, ['cat-file', '-t', head], 'BranchMissing').pipe(
        Effect.map((type) => (type === 'commit' ? head : null)),
        Effect.catchIf(
          (error) => error.reason === 'BranchMissing',
          () => Effect.succeed(null),
        ),
      )
    : Effect.succeed(null)

const readRefs = Effect.fnUntraced(function* (project: string, branch: string) {
  const ref = `refs/heads/${branch}`

  const refs = yield* localGit(project, [
    'for-each-ref',
    '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)',
    ref,
    `refs/remotes/*/${branch}`,
  ])

  const commits = refs.split('\n').flatMap(directCommit)

  const remotes = commits.filter(
    (entry) =>
      entry.ref.startsWith('refs/remotes/') && entry.ref.split('/').slice(3).join('/') === branch,
  )

  return {
    untracked: remotes.length === 0,
    remote: remotes.length === 1 ? (remotes[0] ?? null) : null,
    local: commits.find((entry) => entry.ref === ref)?.head ?? null,
  }
})

const detachedReceipt = ({ admin, path, head }: Current) => ({
  file: join(admin, 'harness-detached-head'),
  value: JSON.stringify([path, head]),
})

export const confirmDetached = (fs: FileSystem.FileSystem, current: Current) => {
  const { file, value } = detachedReceipt(current)

  return fs.writeFileString(file, value, { flag: 'wx' }).pipe(Effect.mapError(fileError))
}

export const recoveredDetached = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  current: Current,
) {
  const { file, value } = detachedReceipt(current)

  return (
    current.branch === null &&
    (yield* pathInfo(fs, file))?.type === 'File' &&
    (yield* metadata(fs, file)) === value
  )
})

const previousBranch = (message: string, branch: string | null, from: string) => {
  if (message.startsWith('checkout:')) {
    const move = /^checkout: moving from (\S+) to (.+)$/u.exec(message)

    if (!move || (branch !== null && move[2] !== branch)) {
      return undefined
    }

    return move[1] === from ? null : move[1]
  }

  if (message.startsWith('Branch:')) {
    const rename = /^Branch: renamed refs\/heads\/(\S+) to refs\/heads\/(\S+)$/u.exec(message)

    return rename?.[2] === branch ? rename[1] : undefined
  }

  return branch
}

const renameRemoval = (line: string | undefined, message: string, head: string, empty: string) =>
  message.startsWith('Branch: renamed ') &&
  line?.startsWith(`${head} ${empty} `) &&
  line.endsWith(`\t${message}`)

const checkoutTransition = (log: string, saved: Saved, current: Current) => {
  const lines = log.trimEnd().split('\n')
  const empty = '0'.repeat(current.head.length)
  let { branch, head } = current

  while (lines.length > 0) {
    const line = lines.pop() ?? ''
    const [from, to] = line.split(' ', 3)

    if (to !== head || !isOid(from)) {
      return false
    }

    if (head === saved.head && branch === saved.branch) {
      return true
    }

    const message = line.slice(line.indexOf('\t') + 1)
    const previous = previousBranch(message, branch, from)

    if (previous === undefined) {
      return false
    }

    branch = previous

    if (from === empty) {
      if (!renameRemoval(lines.pop(), message, head, empty)) {
        return false
      }
    } else {
      head = from
    }
  }

  return false
}

export const confirmedCheckout = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  common: string,
  current: Current,
  saved: Saved,
  ownership: BranchOwnership | undefined,
) {
  if (ownership?.branch === current.branch) {
    if (!(yield* originalBranch(fs, common, ownership, current.head))) {
      return false
    }

    if (saved.branch === current.branch) {
      return true
    }
  }

  if (saved.branch === current.branch && saved.head === current.head) {
    return true
  }

  const log = yield* reflog(fs, join(current.admin, 'logs', 'HEAD'))

  if (log && checkoutTransition(log, saved, current)) {
    return true
  }

  return yield* recoveredDetached(fs, current)
})

export const recoveryRefs = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  common: string,
  saved: Saved,
  ownership: BranchOwnership | undefined,
) {
  const { project, branch, head } = saved
  const fallback = yield* verifiedCommit(project, head)

  if (branch === null || !isBranch(branch)) {
    return { tip: null, local: null, remote: null, head: fallback, fetchable: false }
  }

  const { local, remote, untracked } = yield* readRefs(project, branch)

  const trusted =
    ownership?.branch === branch &&
    local !== null &&
    fallback !== null &&
    (yield* continuous(fs, common, ownership, fallback, local))

  return {
    local,
    tip: trusted ? local : null,
    remote,
    head: fallback,
    fetchable: untracked && !trusted,
  }
})
