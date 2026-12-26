import { basename, dirname, join } from 'node:path'

import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Data, Effect, FileSystem, Option } from 'effect'

import { restoreUpstream, upstreamSettings, writeUpstream } from './branch-upstream.ts'
import type { UpstreamSetting } from './branch-upstream.ts'
import {
  createBranch,
  git,
  GitFailure,
  hasOtherRef,
  inputHash,
  removeWorktree,
  slugPart,
  withoutMonitor,
  worktreeRegistrations,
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
  readonly claim: 'Created' | 'Tracked' | 'Existing'
  readonly upstream?: ReadonlyArray<UpstreamSetting>
}

const unmovedRef = ({
  project,
  ref,
  head,
  token,
  claim,
}: Pick<Allocation, 'project' | 'ref' | 'head' | 'token' | 'claim'>) =>
  Effect.gen(function* () {
    const direct = yield* git(project, ['for-each-ref', '--format=%(objectname)%00%(symref)', ref])

    if (direct !== `${head}\0`) {
      return false
    }

    if (claim === 'Existing') {
      return true
    }

    const entry = yield* git(project, ['reflog', 'show', '-1', '--format=%H %gs', ref, '--'])

    return entry === `${head} ${token}`
  })

const placementToken = (owner: string = crypto.randomUUID()) => `harness-placement-${owner}`

const unchangedCheckout = (allocation: Allocation) =>
  Effect.gen(function* () {
    const status = yield* git(allocation.real, [
      ...withoutMonitor,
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
      !index.split('\0').some((entry) => /^[a-zS] /u.test(entry)) && (yield* unmovedRef(allocation))
    )
  })

const ownsLock = Effect.fnUntraced(function* (real: string, token: string) {
  const fs = yield* FileSystem.FileSystem
  const admin = yield* git(real, ['rev-parse', '--absolute-git-dir'])
  const lock = yield* fs.readFileString(join(admin, 'locked'))

  return lock.trimEnd() === token
})

const releaseCheckout = (allocation: Allocation, entry: ReadonlyArray<string>, reserved: boolean) =>
  Effect.gen(function* () {
    const { project, path, real, token, ref, head } = allocation
    const fs = yield* FileSystem.FileSystem

    if (
      !entry.includes(`locked ${token}`) ||
      (yield* fs.realPath(path)) !== real ||
      !(yield* ownsLock(real, token))
    ) {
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
    const { project, path, real, ref, head, upstream = [] } = allocation
    const fs = yield* FileSystem.FileSystem
    const entries = yield* worktreeRegistrations(project)
    const checkout = entries.find(([location]) => location === `worktree ${real}`)
    const owned = yield* reserved(path)

    if (checkout && !(yield* releaseCheckout(allocation, checkout, owned))) {
      return
    }

    if (
      allocation.claim === 'Existing' ||
      owned ||
      (yield* fs.exists(path)) ||
      (yield* worktreeRegistrations(project)).some((entry) => entry.includes(`branch ${ref}`))
    ) {
      return
    }

    if ((yield* hasOtherRef(project, ref, head)) && (yield* unmovedRef(allocation))) {
      yield* git(project, ['update-ref', '--no-deref', '-d', ref, head])

      yield* restoreUpstream(project, upstream)
    }
  }).pipe(Effect.catch(() => Effect.logWarning('Could not release a new worktree allocation.')))

type BranchChoice = {
  readonly name?: string
  readonly automaticName: string
  readonly branches: ReadonlyArray<string>
}

export const branchCandidates = ({
  name,
  automaticName,
  branches,
}: BranchChoice): Effect.Effect<
  Iterable<{ readonly branch: string; readonly suffix: string }>,
  BranchNameConflict
> => {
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

  return Effect.suspend(() => {
    const free = Array.from(candidates())

    return free.length === 0 ? Effect.fail(new BranchNameConflict()) : Effect.succeed(free)
  })
}

const freeLocation = (
  root: string,
  directory: string,
  reserved: (path: string) => Effect.Effect<boolean>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = join(root, directory)

    if ((yield* fs.exists(path)) || (yield* reserved(path))) {
      return Option.none<{ readonly path: string; readonly real: string }>()
    }

    yield* fs.makeDirectory(root, { recursive: true })

    return Option.some({ path, real: join(yield* fs.realPath(root), directory) })
  })

const addLockedWorktree = ({ project, real, token }: Allocation, branch: string) =>
  git(project, ['worktree', 'add', '--lock', '--reason', token, real, branch]).pipe(
    Effect.uninterruptible,
  )

const noFreeName = () =>
  new GitFailure({ args: ['worktree', 'add'], output: 'No free worktree name' })

export const unlockPlacedWorktree = Effect.fnUntraced(function* (
  project: string,
  path: string,
  owner: string,
) {
  const fs = yield* FileSystem.FileSystem
  const token = placementToken(owner)
  const real = join(yield* fs.realPath(dirname(path)), owner)

  if (basename(path) !== owner || (yield* fs.realPath(path)) !== real) {
    return yield* noFreeName()
  }

  const entry = (yield* worktreeRegistrations(project)).find(
    ([location]) => location === `worktree ${real}`,
  )

  if (!entry) {
    return yield* noFreeName()
  }

  if (entry.includes(`locked ${token}`)) {
    if (!(yield* ownsLock(real, token))) {
      return yield* noFreeName()
    }

    yield* git(project, ['worktree', 'unlock', real])
  }
})

type NewWorktree = BranchChoice & {
  readonly project: string
  readonly start: Effect.Effect<string, GitFailure | WorkspaceError>
  readonly root: string
  readonly reserved: (path: string) => Effect.Effect<boolean>
  readonly allocation?: string | undefined
}

const registrationField = (entry: ReadonlyArray<string>, prefix: string) =>
  entry.find((line) => line.startsWith(prefix))?.slice(prefix.length)

const allocatedBranch = (options: NewWorktree, branch: string) =>
  options.name === undefined
    ? branch === options.automaticName || branch.startsWith(`${options.automaticName}-`)
    : branch === options.name

const placedWorktree = (
  options: NewWorktree,
  { path, head, token }: Allocation,
  branch: string,
) => ({
  path,
  automaticBranch: options.name === undefined ? { branch, head, token } : undefined,
})

const recoverBranch = Effect.fnUntraced(function* (
  options: NewWorktree,
  owner: string,
  entries: ReadonlyArray<ReadonlyArray<string>>,
) {
  const { project, root, reserved } = options
  const token = placementToken(owner)

  for (const branch of options.branches) {
    if (!allocatedBranch(options, branch)) {
      continue
    }

    const ref = `refs/heads/${branch}`
    const head = yield* git(project, ['show-ref', '--verify', '--hash', ref])
    const claim = { project, ref, head, token, claim: 'Created' } as const

    if (!(yield* unmovedRef(claim))) {
      continue
    }

    const location = yield* freeLocation(root, owner, reserved)

    if (
      Option.isNone(location) ||
      entries.some(
        (lines) =>
          lines.includes(`branch ${ref}`) || lines[0] === `worktree ${location.value.real}`,
      )
    ) {
      return yield* noFreeName()
    }

    const allocation = { ...claim, ...location.value }

    yield* Effect.acquireRelease(Effect.void, () => releaseAllocation(allocation, reserved))

    yield* addLockedWorktree(allocation, branch)

    return placedWorktree(options, allocation, branch)
  }
})

const recoverAllocation = Effect.fnUntraced(function* (options: NewWorktree, owner: string) {
  const { project, root, reserved } = options
  const fs = yield* FileSystem.FileSystem
  const token = placementToken(owner)

  const entries = yield* worktreeRegistrations(project)
  const entry = entries.find((lines) => lines.includes(`locked ${token}`))

  const path = join(root, owner)

  if (!entry) {
    if (yield* fs.exists(path)) {
      return yield* noFreeName()
    }

    return yield* recoverBranch(options, owner, entries)
  }

  const real = join(yield* fs.realPath(root), owner)
  const head = registrationField(entry, 'HEAD ')
  const branch = registrationField(entry, 'branch refs/heads/')

  if (!branch || !head || !allocatedBranch(options, branch)) {
    return yield* noFreeName()
  }

  if (entry[0] !== `worktree ${real}` || (yield* fs.realPath(path)) !== real) {
    return yield* noFreeName()
  }

  const ref = `refs/heads/${branch}`
  const allocation = { project, path, real, ref, head, token, claim: 'Created' } as const

  if ((yield* reserved(path)) || !(yield* unchangedCheckout(allocation))) {
    return yield* noFreeName()
  }

  yield* Effect.acquireRelease(Effect.void, () => releaseAllocation(allocation, reserved))

  return placedWorktree(options, allocation, branch)
})

export const allocateWorktree = (options: NewWorktree) =>
  Effect.gen(function* () {
    if (options.allocation) {
      const recovered = yield* recoverAllocation(options, options.allocation)

      if (recovered) {
        return recovered
      }
    }

    const candidates = yield* branchCandidates(options)
    const head = yield* options.start
    const slug = slugPart(options.name ?? '') || crypto.randomUUID()

    for (const { branch, suffix } of candidates) {
      const directory = options.allocation ?? `${slug}${suffix}`
      const location = yield* freeLocation(options.root, directory, options.reserved)

      if (Option.isNone(location)) {
        continue
      }

      const { path, real } = location.value
      const project = options.project
      const ref = `refs/heads/${branch}`

      const token = placementToken(options.allocation)
      const allocation = { project, path, real, ref, head, token, claim: 'Created' } as const

      yield* Effect.acquireRelease(createBranch(project, ref, head, token), () =>
        releaseAllocation(allocation, options.reserved),
      )

      yield* addLockedWorktree(allocation, branch)

      return placedWorktree(options, allocation, branch)
    }

    return yield* noFreeName()
  })

export const adoptBranchWorktree = (options: {
  readonly project: string
  readonly branch: string
  readonly inputId: string
  readonly root: string
  readonly reserved: (path: string) => Effect.Effect<boolean>
}) =>
  Effect.gen(function* () {
    const { project, branch, inputId, root, reserved } = options
    const fs = yield* FileSystem.FileSystem
    const ref = `refs/heads/${branch}`
    const token = placementToken(inputHash(inputId))

    const entry = (yield* worktreeRegistrations(project)).find(
      (lines) => lines.includes(`branch ${ref}`) && lines.includes(`locked ${token}`),
    )

    const real = entry?.[0]?.slice('worktree '.length)

    if (real === undefined || dirname(real) !== (yield* fs.realPath(root))) {
      return Option.none<string>()
    }

    const path = join(root, basename(real))
    const head = yield* git(project, ['show-ref', '--verify', '--hash', ref])
    const allocation = { project, path, real, ref, head, token, claim: 'Existing' } as const

    const intact =
      !(yield* reserved(path)) &&
      (yield* unchangedCheckout(allocation).pipe(Effect.orElseSucceed(() => false)))

    if (!intact) {
      return Option.none<string>()
    }

    yield* Effect.acquireRelease(Effect.void, () => releaseAllocation(allocation, reserved))

    return Option.some(path)
  })

export const allocateBranchWorktree = (options: {
  readonly project: string
  readonly branch: string
  readonly inputId: string
  readonly remote: string | undefined
  readonly root: string
  readonly reserved: (path: string) => Effect.Effect<boolean>
}) =>
  Effect.gen(function* () {
    const { project, branch, inputId, remote, root, reserved } = options
    const claim: Allocation['claim'] = remote === undefined ? 'Existing' : 'Tracked'
    const slug = slugPart(branch) || crypto.randomUUID()

    for (let attempt = 1; attempt <= 50; attempt++) {
      const directory = attempt === 1 ? slug : `${slug}-${attempt}`
      const location = yield* freeLocation(root, directory, reserved)

      if (Option.isNone(location)) {
        continue
      }

      const { path, real } = location.value
      const ref = `refs/heads/${branch}`

      const head = yield* git(project, [
        'show-ref',
        '--verify',
        '--hash',
        remote === undefined ? ref : `refs/remotes/${remote}/${branch}`,
      ])

      const token = placementToken(inputHash(inputId))

      const upstream = remote === undefined ? [] : yield* upstreamSettings(project, branch, remote)

      const allocation = { project, path, real, ref, head, token, claim, upstream }

      yield* Effect.acquireRelease(
        claim === 'Tracked' ? createBranch(project, ref, head, token) : Effect.succeed(''),
        () => releaseAllocation(allocation, reserved),
      )

      yield* writeUpstream(project, upstream)

      yield* addLockedWorktree(allocation, branch)

      return path
    }

    return yield* noFreeName()
  })
