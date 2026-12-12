import { join } from 'node:path'

import { Data, Effect, FileSystem } from 'effect'

import {
  createBranch,
  git,
  GitFailure,
  hasOtherRef,
  removeWorktree,
  slugPart,
} from './git-checkout.ts'
import { suggestedBranchLimit } from './workspace-name-generation.ts'

class BranchNameConflict extends Data.TaggedError('BranchNameConflict') {}

type Allocation = {
  readonly project: string
  readonly path: string
  readonly real: string
  readonly ref: string
  readonly head: string
  readonly token: string
}

const registrations = (project: string) =>
  git(project, ['worktree', 'list', '--porcelain', '-z']).pipe(
    Effect.map((list) => list.split('\0\0').map((entry) => entry.split('\0'))),
  )

const originalRef = ({ project, ref, head, token }: Allocation) =>
  Effect.gen(function* () {
    const direct = yield* git(project, ['for-each-ref', '--format=%(objectname)%00%(symref)', ref])

    if (direct !== `${head}\0`) {
      return false
    }

    const entry = yield* git(project, ['reflog', 'show', '-1', '--format=%H %gs', ref, '--'])

    return entry === `${head} ${token}`
  })

const unchangedCheckout = (allocation: Allocation) =>
  Effect.gen(function* () {
    const status = yield* git(allocation.real, [
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--ignored',
      '--ignore-submodules=none',
    ])

    if (status !== '') {
      return false
    }

    const index = yield* git(allocation.real, ['ls-files', '-v', '-z'])

    return (
      !index.split('\0').some((entry) => /^[a-zS] /u.test(entry)) &&
      (yield* originalRef(allocation))
    )
  })

const releaseCheckout = (allocation: Allocation, entry: ReadonlyArray<string>, reserved: boolean) =>
  Effect.gen(function* () {
    const { project, path, real, token, ref, head } = allocation
    const fs = yield* FileSystem.FileSystem

    if (!entry.includes(`locked ${token}`) || (yield* fs.realPath(path)) !== real) {
      return false
    }

    const admin = yield* git(real, ['rev-parse', '--absolute-git-dir'])
    const lock = yield* fs.readFileString(join(admin, 'locked'))

    if (lock.trimEnd() !== token) {
      return false
    }

    const remove =
      !reserved &&
      entry.includes(`branch ${ref}`) &&
      entry.includes(`HEAD ${head}`) &&
      (yield* unchangedCheckout(allocation))

    yield* git(project, ['worktree', 'unlock', real])

    if (!remove) {
      return false
    }

    yield* removeWorktree(project, real, false)

    return true
  })

const releaseAllocation = (
  allocation: Allocation,
  reserved: (path: string) => Effect.Effect<boolean>,
) =>
  Effect.gen(function* () {
    const { project, path, real, ref, head } = allocation
    const fs = yield* FileSystem.FileSystem
    const entries = yield* registrations(project)
    const checkout = entries.find(([location]) => location === `worktree ${real}`)
    const owned = yield* reserved(path)

    if (checkout && !(yield* releaseCheckout(allocation, checkout, owned))) {
      return
    }

    if (
      owned ||
      (yield* fs.exists(path)) ||
      (yield* registrations(project)).some((entry) => entry.includes(`branch ${ref}`))
    ) {
      return
    }

    if ((yield* hasOtherRef(project, ref, head)) && (yield* originalRef(allocation))) {
      yield* git(project, ['update-ref', '--no-deref', '-d', ref, head])
    }
  }).pipe(Effect.catch(() => Effect.logWarning('Could not release a new worktree allocation.')))

type BranchChoice = {
  readonly name?: string
  readonly automaticName: string
  readonly branches: ReadonlyArray<string>
}

export const branchCandidates = ({ name, automaticName, branches }: BranchChoice) => {
  const requested = name ?? automaticName

  const refTaken = (branch: string) =>
    branches.some((ref) => ref === branch || ref.startsWith(`${branch}/`))

  if (
    branches.some((ref) => requested.startsWith(`${ref}/`)) ||
    (name !== undefined && refTaken(name))
  ) {
    return Effect.fail(new BranchNameConflict())
  }

  function* candidates() {
    for (let attempt = 1; attempt <= 50; attempt++) {
      const suffix = attempt === 1 ? '' : `-${attempt}`

      const base = suffix
        ? automaticName.slice(0, suggestedBranchLimit - suffix.length).replace(/-$/u, '')
        : automaticName

      const branch = name ?? `${base}${suffix}`

      if (!refTaken(branch)) {
        yield { branch, suffix }
      }
    }
  }

  return Effect.sync(candidates)
}

export const allocateWorktree = (
  options: BranchChoice & {
    readonly project: string
    readonly base: string
    readonly root: string
    readonly reserved: (path: string) => Effect.Effect<boolean>
  },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const candidates = yield* branchCandidates(options)
    const slug = slugPart(options.name ?? '') || crypto.randomUUID()

    for (const { branch, suffix } of candidates) {
      const directory = `${slug}${suffix}`
      const path = join(options.root, directory)

      if ((yield* fs.exists(path)) || (yield* options.reserved(path))) {
        continue
      }

      yield* fs.makeDirectory(options.root, { recursive: true })

      const project = options.project
      const real = join(yield* fs.realPath(options.root), directory)
      const ref = `refs/heads/${branch}`

      const head = yield* git(project, [
        'show-ref',
        '--verify',
        '--hash',
        `refs/heads/${options.base}`,
      ])

      const token = `harness-placement-${crypto.randomUUID()}`

      yield* Effect.acquireRelease(createBranch(project, ref, head, token), () =>
        releaseAllocation({ project, path, real, ref, head, token }, options.reserved),
      )

      yield* git(project, ['worktree', 'add', '--lock', '--reason', token, real, branch]).pipe(
        Effect.uninterruptible,
      )

      return {
        path,
        automaticBranch: options.name === undefined ? { branch, head, token } : undefined,
      }
    }

    return yield* Effect.fail(
      new GitFailure({ args: ['worktree', 'add'], output: 'No free worktree name' }),
    )
  })
