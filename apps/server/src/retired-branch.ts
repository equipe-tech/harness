import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option } from 'effect'

import { remoteNames } from './automatic-branch.ts'
import {
  branchExists,
  branchHolder,
  createBranch,
  git,
  hasOtherRef,
  refExists,
} from './git-checkout.ts'

type Branches = ThreadCatalog['Service']['branches']

type Revision = {
  readonly project: string
  readonly path: string
  readonly branch: string | null
  readonly head: string
}

const retiredRef = (branch: string, head: string) => `refs/harness/retired/${branch}/${head}`

const lines = (output: string) => output.split('\n').filter(Boolean)

const remoteDefaults = (project: string) =>
  git(project, ['for-each-ref', '--format=%(symref)', 'refs/remotes/*/HEAD']).pipe(
    Effect.map((refs) => new Set(lines(refs))),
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

const defaultRef = (project: string) =>
  remoteDefaults(project).pipe(
    Effect.map(([target, ...others]) =>
      target === undefined || others.length > 0 ? null : target,
    ),
  )

const mergedBranches = Effect.fnUntraced(function* (project: string, target: string) {
  const mainline = new Set(lines(yield* git(project, ['rev-list', '--first-parent', target])))
  const remote = new Set(yield* remoteNames(project))

  const merged = yield* git(project, [
    'for-each-ref',
    `--merged=${target}`,
    '--format=%(refname:lstrip=2)%00%(objectname)%00%(symref)%(worktreepath)',
    'refs/heads',
  ])

  return lines(merged).flatMap((line) => {
    const [branch = '', head = '', held] = line.split('\0')

    return held === '' && !mainline.has(head) && !remote.has(branch) ? [{ branch, head }] : []
  })
})

const settled = Effect.fnUntraced(function* (
  branches: Branches,
  { project, path, head }: Revision,
  branch: string,
) {
  const pullRequests = yield* branches
    .pullRequestHeads(path, branch)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))

  if (pullRequests.length > 0) {
    return pullRequests.includes(head) || (yield* onRemote(project, head))
  }

  const target = yield* defaultRef(project)

  return (
    target !== null &&
    (yield* mergedBranches(project, target)).some((merged) => merged.branch === branch)
  )
})

export const retireBranch = (branches: Branches, revision: Revision) =>
  Effect.gen(function* () {
    const { project, branch, head } = revision

    if (branch === null || (yield* directTip(project, branch)) !== `${head}\0`) {
      return
    }

    const defaults = [...(yield* remoteDefaults(project))].map(branchName)

    if (defaults.includes(branch) || Option.isSome(yield* branchHolder(project, branch))) {
      return
    }

    if (!(yield* settled(branches, revision, branch))) {
      return
    }

    yield* git(
      project,
      ['update-ref', '--no-deref', '--stdin'],
      `update ${retiredRef(branch, head)} ${head}\ndelete refs/heads/${branch} ${head}\n`,
    )
  }).pipe(Effect.catch(() => Effect.logWarning('Kept a settled branch after worktree removal.')))

export const isDisplaced = Effect.fnUntraced(function* ({ project, branch, head }: Revision) {
  if (branch === null || !(yield* refExists(project, retiredRef(branch, head)))) {
    return false
  }

  const tip = yield* directTip(project, branch)

  return tip !== '' && tip !== `${head}\0`
})

const recreate = Effect.fnUntraced(function* (
  branches: Branches,
  { project, path, head }: Revision,
  branch: string,
) {
  const ref = `refs/heads/${branch}`
  const ownership = Option.getOrUndefined(yield* branches.find(path))
  const owned = ownership?.project === project && ownership.branch === branch
  const base = owned ? ownership.head : head

  yield* createBranch(project, ref, base, owned ? ownership.token : 'Branch: restored')

  if (base !== head) {
    yield* git(project, ['update-ref', '--no-deref', '-m', 'Branch: restored', ref, head, base])
  }

  yield* git(project, ['update-ref', '--no-deref', '-d', retiredRef(branch, head), head])
})

export const restoreRetiredBranch = (branches: Branches, revision: Revision) =>
  Effect.gen(function* () {
    const { project, branch, head } = revision

    if (
      branch !== null &&
      !(yield* branchExists(project, branch)) &&
      (yield* refExists(project, retiredRef(branch, head)))
    ) {
      yield* recreate(branches, revision, branch)
    }
  }).pipe(Effect.catch(() => Effect.logWarning('Could not recreate a retired branch.')))

export const forgetRetiredBranch = ({ project, branch, head }: Revision) =>
  Effect.gen(function* () {
    if (branch === null) {
      return
    }

    const ref = retiredRef(branch, head)

    if ((yield* refExists(project, ref)) && (yield* hasOtherRef(project, ref, head))) {
      yield* git(project, ['update-ref', '--no-deref', '-d', ref, head])
    }
  }).pipe(Effect.ignore)

export const retireMergedBranches = (project: string, reserved: ReadonlySet<string>) =>
  Effect.gen(function* () {
    const target = yield* defaultRef(project).pipe(Effect.orElseSucceed(() => null))

    if (target === null) {
      return
    }

    const merged = (yield* mergedBranches(project, target)).filter(
      ({ branch }) => !reserved.has(branch),
    )

    if (merged.length === 0) {
      return
    }

    yield* git(
      project,
      ['update-ref', '--no-deref', '--stdin'],
      merged.map(({ branch, head }) => `update ${retiredRef(branch, head)} ${head}\n`).join(''),
    )

    yield* git(project, ['branch', '-q', '-D', '--', ...merged.map(({ branch }) => branch)])

    yield* Effect.logInfo('Retired merged branches.').pipe(
      Effect.annotateLogs({ project, count: merged.length }),
    )
  }).pipe(Effect.catch(() => Effect.logWarning('Kept some merged branches.')))
