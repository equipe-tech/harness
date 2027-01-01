import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option } from 'effect'

import { conflict, localGit } from './checkout-repair-path.ts'
import {
  createBranch,
  git,
  hasOtherRef,
  localBranches,
  provisionalBranch,
  restoreWorktree,
} from './git-checkout.ts'
import type { WorktreeInspection } from './git-checkout.ts'

type Branches = ThreadCatalog['Service']['branches']

export type BranchOwnership = Option.Option.Value<Effect.Success<ReturnType<Branches['find']>>>

const anchor = (token: string) => `refs/harness/reclaimed/${token}`

export const remoteNames = (project: string) =>
  git(project, ['for-each-ref', '--format=%(refname:lstrip=3)', 'refs/remotes']).pipe(
    Effect.map((refs) => refs.split('\n').filter(Boolean)),
  )

export const pristineBranch = ({ project, branch, head, token }: BranchOwnership) =>
  Effect.gen(function* () {
    const ref = `refs/heads/${branch}`

    const current = yield* git(project, [
      'for-each-ref',
      '--format=%(objectname)%00%(symref)%00%(upstream)',
      ref,
    ])

    if (current !== `${head}\0\0` || (yield* remoteNames(project)).includes(branch)) {
      return false
    }

    const config = yield* git(project, ['config', '--name-only', '--list'])

    if (config.split('\n').some((name) => name.startsWith(`branch.${branch}.`))) {
      return false
    }

    const log = yield* git(project, ['reflog', 'show', '-64', '--format=%H %gs', ref, '--'])
    const entries = log.split('\n')

    return (
      entries.pop() === `${head} ${token}` &&
      entries.every((entry) => entry.startsWith(`${head} Branch: renamed refs/heads/`))
    )
  })

const removeUnusedRef = (ownership: BranchOwnership, mode: 'archive' | 'discard' | 'rollback') =>
  Effect.gen(function* () {
    const { project, branch, head, token } = ownership
    const ref = `refs/heads/${branch}`
    const checkouts = yield* git(project, ['worktree', 'list', '--porcelain', '-z'])

    if (checkouts.split('\0').includes(`branch ${ref}`) || !(yield* pristineBranch(ownership))) {
      return
    }

    if (mode === 'discard' && !(yield* hasOtherRef(project, ref, head))) {
      return
    }

    const protect = mode === 'archive' ? `create ${anchor(token)} ${head}\n` : ''

    yield* git(
      project,
      ['update-ref', '--no-deref', '--stdin'],
      `${protect}delete ${ref} ${head}\n`,
    )
  })

export const releaseAutomaticBranch = (
  branches: Branches,
  project: string,
  path: string,
  inspection: Extract<WorktreeInspection, { _tag: 'Inspected' }>,
  mode: 'archive' | 'discard',
) =>
  Effect.gen(function* () {
    const saved = yield* branches.find(path)

    if (Option.isNone(saved) || inspection.losses.length > 0) {
      return
    }

    const { branch, head } = saved.value

    if (
      saved.value.project !== project ||
      branch !== inspection.branch ||
      head !== inspection.head
    ) {
      return
    }

    yield* removeUnusedRef(saved.value, mode)
  }).pipe(Effect.catch(() => Effect.logWarning('Kept an automatic branch after worktree removal.')))

export const forgetAutomaticBranch = (branches: Branches, project: string, path: string) =>
  Effect.gen(function* () {
    const saved = yield* branches.find(path)

    if (Option.isSome(saved) && saved.value.project === project) {
      const { head, token } = saved.value

      if (
        yield* hasOtherRef(project, anchor(token), head).pipe(Effect.orElseSucceed(() => false))
      ) {
        yield* git(project, ['update-ref', '--no-deref', '-d', anchor(token), head]).pipe(
          Effect.ignore,
        )
      }

      yield* branches.forget(path)
    }
  })

type Saved = Parameters<typeof restoreWorktree>[0]

export const retryAutomaticRestore = Effect.fnUntraced(function* (
  branches: Branches,
  { path, project, head }: Saved,
  token: string,
  present: boolean,
) {
  const restored = Option.getOrUndefined(yield* branches.find(path))

  if (
    restored?.token !== token ||
    restored.project !== project ||
    restored.head !== head ||
    !(yield* pristineBranch(restored))
  ) {
    return yield* conflict()
  }

  if (!present) {
    yield* localGit(
      project,
      ['worktree', 'add', '--no-guess-remote', '--', path, restored.branch],
      'WorktreeConflict',
    )
  }

  return restored.branch
})

export const reopenWorktree = (branches: Branches, saved: Saved) =>
  Effect.gen(function* () {
    const { path, project, head } = saved
    const ownership = yield* branches.find(path)

    if (
      Option.isNone(ownership) ||
      ownership.value.project !== project ||
      ownership.value.branch !== saved.branch ||
      ownership.value.head !== head
    ) {
      return yield* restoreWorktree(saved)
    }

    const { branch, token } = ownership.value
    const backup = anchor(token)
    const protectedHead = yield* git(project, ['for-each-ref', '--format=%(objectname)', backup])

    if (protectedHead !== head) {
      return yield* restoreWorktree(saved)
    }

    const taken = [...(yield* localBranches(project)), ...(yield* remoteNames(project))]

    const preferred = taken.some((ref) => branch.startsWith(`${ref}/`))
      ? provisionalBranch(token)
      : branch

    let name = preferred

    for (let i = 2; taken.some((ref) => ref === name || ref.startsWith(`${name}/`)); i++) {
      name = `${preferred}-${i}`
    }

    const restored = { ...ownership.value, branch: name }

    yield* createBranch(project, `refs/heads/${name}`, head, token)

    yield* restoreWorktree({ ...saved, branch: name }).pipe(
      Effect.tapError(() => removeUnusedRef(restored, 'rollback').pipe(Effect.ignore)),
    )

    yield* branches.restore(ownership.value, name)

    yield* git(project, ['update-ref', '--no-deref', '-d', backup, head])
  }).pipe(Effect.uninterruptible)
