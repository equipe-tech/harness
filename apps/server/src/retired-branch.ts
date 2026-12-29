import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option } from 'effect'

import { remoteNames } from './automatic-branch.ts'
import {
  branchHolder,
  git,
  hasOtherRef,
  localBranches,
  refExists,
  worktreeRegistrations,
} from './git-checkout.ts'

type Catalog = ThreadCatalog['Service']

type Branches = Catalog['branches']

type Revision = {
  readonly project: string
  readonly path: string
  readonly branch: string | null
  readonly head: string
}

type Tip = { readonly branch: string; readonly head: string }

const retiredRef = ({ branch, head }: Tip) => `refs/harness/retired/${branch}/${head}`

const lines = (output: string) => output.split('\n').filter(Boolean)

const writeRefs = (project: string, args: ReadonlyArray<string>, input?: string) =>
  git(project, ['-c', 'core.hooksPath=/dev/null', 'update-ref', '--no-deref', ...args], input)

const retirement = (tip: Tip) =>
  `update ${retiredRef(tip)} ${tip.head}\ndelete refs/heads/${tip.branch} ${tip.head}\n`

const remoteDefaults = (project: string) =>
  git(project, ['for-each-ref', '--format=%(symref)', 'refs/remotes/*/HEAD']).pipe(
    Effect.map((refs) => [...new Set(lines(refs))]),
  )

const branchName = (remoteRef: string) => remoteRef.split('/').slice(3).join('/')

const directTip = (project: string, branch: string) =>
  git(project, ['for-each-ref', '--format=%(objectname)%00%(symref)', `refs/heads/${branch}`])

const onRemote = (project: string, head: string) =>
  git(project, [
    'for-each-ref',
    '--contains',
    head,
    '--count=1',
    '--format=%(refname)',
    'refs/remotes',
  ]).pipe(Effect.map((holders) => holders.length > 0))

export const mergedBranches = Effect.fnUntraced(function* (project: string, pattern: string) {
  const [target, ...others] = yield* remoteDefaults(project)

  if (target === undefined || others.length > 0) {
    return []
  }

  const listed = yield* git(project, [
    'for-each-ref',
    `--merged=${target}`,
    '--format=%(refname:lstrip=2)%00%(objectname)%00%(symref)%(worktreepath)',
    pattern,
  ])

  const remote = new Set(yield* remoteNames(project))

  const merged = lines(listed).flatMap((line): ReadonlyArray<Tip> => {
    const [branch = '', head = '', held] = line.split('\0')

    return held === '' && !remote.has(branch) ? [{ branch, head }] : []
  })

  const [first, ...rest] = merged

  if (first === undefined) {
    return []
  }

  const range = rest.length === 0 ? [target, '--not', `${first.head}^@`] : [target]
  const mainline = new Set(lines(yield* git(project, ['rev-list', '--first-parent', ...range])))

  return merged.filter(({ head }) => !mainline.has(head))
})

const settled = Effect.fnUntraced(function* (
  branches: Branches,
  { project, path }: Revision,
  { branch, head }: Tip,
) {
  const pullRequests = yield* branches
    .pullRequestHeads(path)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<Tip> => []))

  if (pullRequests.some((linked) => linked.head === head)) {
    return true
  }

  if (pullRequests.some((linked) => linked.branch === branch)) {
    return yield* onRemote(project, head)
  }

  return (yield* mergedBranches(project, `refs/heads/${branch}`)).length > 0
})

export const retireBranch = (
  branches: Branches,
  revision: Revision,
  reserved: ReadonlySet<string>,
) =>
  Effect.gen(function* () {
    const { project, branch, head } = revision

    if (
      branch === null ||
      reserved.has(branch) ||
      (yield* directTip(project, branch)) !== `${head}\0`
    ) {
      return
    }

    const defaults = (yield* remoteDefaults(project)).map(branchName)

    if (defaults.includes(branch) || Option.isSome(yield* branchHolder(project, branch))) {
      return
    }

    if (yield* settled(branches, revision, { branch, head })) {
      yield* writeRefs(project, ['--stdin'], retirement({ branch, head }))
    }
  }).pipe(Effect.catch(() => Effect.logWarning('Kept a settled branch after worktree removal.')))

export const retireMergedBranches = Effect.fnUntraced(function* (
  project: string,
  merged: ReadonlyArray<Tip>,
) {
  const held = new Set((yield* worktreeRegistrations(project)).flat())
  const free = merged.filter(({ branch }) => !held.has(`branch refs/heads/${branch}`))

  if (free.length === 0) {
    return
  }

  yield* writeRefs(project, ['--stdin'], free.map(retirement).join('')).pipe(
    Effect.catch(() =>
      Effect.forEach(
        free,
        (tip) => writeRefs(project, ['--stdin'], retirement(tip)).pipe(Effect.ignore),
        { discard: true },
      ),
    ),
  )
})

const allocation = Effect.fnUntraced(function* (
  branches: Branches,
  { project, path }: Revision,
  branch: string,
) {
  const saved = Option.getOrUndefined(yield* branches.find(path))

  if (saved?.project !== project || saved.branch !== branch) {
    return null
  }

  const log = yield* git(project, [
    'reflog',
    'show',
    '--format=%H %gs',
    `refs/heads/${branch}`,
    '--',
  ]).pipe(Effect.orElseSucceed(() => ''))

  const entries = lines(log)

  return {
    head: saved.head,
    token: saved.token,
    original: entries.at(-1) === `${saved.head} ${saved.token}`,
    unfinished: entries.length === 1,
  }
})

const nameBlocked = (project: string, branch: string) =>
  localBranches(project).pipe(
    Effect.map((names) =>
      names.some((name) => name.startsWith(`${branch}/`) || branch.startsWith(`${name}/`)),
    ),
  )

export const isDisplaced = Effect.fnUntraced(function* (branches: Branches, revision: Revision) {
  const { project, branch, head } = revision

  if (branch === null || !(yield* refExists(project, retiredRef({ branch, head })))) {
    return false
  }

  if (yield* nameBlocked(project, branch)) {
    return true
  }

  const tip = yield* directTip(project, branch)

  if (tip === '') {
    return false
  }

  const allocated = yield* allocation(branches, revision, branch)

  if (allocated === null || !allocated.original) {
    return allocated !== null || tip !== `${head}\0`
  }

  return tip !== `${head}\0` && !(allocated.unfinished && tip === `${allocated.head}\0`)
})

export const restoreRetiredBranch = Effect.fnUntraced(function* (
  branches: Branches,
  revision: Revision,
) {
  const { project, branch, head } = revision

  if (branch === null || !(yield* refExists(project, retiredRef({ branch, head })))) {
    return
  }

  const tip = yield* directTip(project, branch)

  if (tip === `${head}\0`) {
    return
  }

  const allocated = yield* allocation(branches, revision, branch)
  const base = allocated?.head ?? head
  const ref = `refs/heads/${branch}`

  if (tip === '') {
    const message = allocated?.token ?? 'Branch: restored'

    yield* writeRefs(project, ['--create-reflog', '-m', message, ref, base, ''])
  }

  if (base !== head) {
    yield* writeRefs(project, ['-m', 'Branch: restored', ref, head, base])
  }
})

export const releaseRetiredBranch = (
  archives: Catalog['archives'],
  { project, branch, head }: Revision,
) =>
  Effect.gen(function* () {
    if (branch === null || (yield* archives.reclaimedRevision({ project, branch, head }))) {
      return
    }

    const ref = retiredRef({ branch, head })

    if ((yield* refExists(project, ref)) && (yield* hasOtherRef(project, ref, head))) {
      yield* writeRefs(project, ['-d', ref, head])
    }
  }).pipe(Effect.ignore)
