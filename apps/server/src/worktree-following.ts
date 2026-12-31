import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option } from 'effect'
import type { FileSystem, Scope } from 'effect'

import type { Exclusive } from './branch-sweep.ts'
import { within } from './checkout-access.ts'
import type { PlacedThread } from './checkout-registration.ts'
import {
  checkDestination,
  conflict,
  linkedDirectory,
  linkedHead,
  pathInfo,
  repository,
} from './checkout-repair-path.ts'
import { matchesDirectory } from './checkout-repair.ts'
import { registeredPath, worktreeRegistrations } from './git-checkout.ts'
import type { WorktreeAddition } from './worktree-additions.ts'
import type { WorktreeCommand } from './worktree-commands.ts'

type Worktree = { readonly path: string; readonly branch: string }

type Followed =
  | { readonly _tag: 'Moved'; readonly path: string }
  | { readonly _tag: 'Unmatched' | 'Deferred' }

const unmatched: Followed = { _tag: 'Unmatched' }

type Dependencies = {
  readonly fs: FileSystem.FileSystem
  readonly catalog: ThreadCatalog['Service']
  readonly exclusive: Exclusive
  readonly reserved: (path: string) => Effect.Effect<boolean>
  readonly observe: (thread: PlacedThread) => Effect.Effect<void>
  readonly temporaryRoots: ReadonlyArray<string>
}

const branchLine = 'branch refs/heads/'

const usableWorktree = (entry: ReadonlyArray<string>): ReadonlyArray<Worktree> => {
  const branch = entry.find((line) => line.startsWith(branchLine))?.slice(branchLine.length)

  if (!branch || entry.some((line) => /^(?:locked|prunable)(?: |$)/u.test(line))) {
    return []
  }

  return registeredPath(entry).map((path) => ({ path, branch }))
}

const names = ({ path, branch }: Worktree, addition: WorktreeAddition) => {
  if (addition.exact) {
    return addition.path === path
  }

  return addition.path === '' ? addition.branch === branch : path.endsWith(`/${addition.path}`)
}

const isUnnamed = ({ path, branch }: WorktreeAddition) => path === '' && branch === undefined

const additionsDuring = (commands: ReadonlyArray<WorktreeCommand>, created: number | undefined) =>
  created === undefined
    ? []
    : commands
        .filter(({ startedAt, endedAt }) => startedAt <= created && created <= endedAt)
        .flatMap(({ additions }) => additions)

export const inMainCheckout = ({ cwd, project }: Pick<PlacedThread, 'cwd' | 'project'>) =>
  project === null || project === cwd

export const makeWorktreeFollowing = ({
  fs,
  catalog,
  exclusive,
  reserved,
  observe,
  temporaryRoots,
}: Dependencies) => {
  const { followedWorktrees } = catalog

  const realPath = (path: string) => fs.realPath(path).pipe(Effect.orElseSucceed(() => path))

  const withRealPaths = (command: WorktreeCommand) =>
    Effect.forEach(command.additions, (addition) =>
      addition.exact
        ? Effect.map(realPath(addition.path), (path) => ({ ...addition, path }))
        : Effect.succeed(addition),
    ).pipe(Effect.map((additions) => ({ ...command, additions })))

  const isTemporary = Effect.fnUntraced(function* (path: string) {
    const roots = yield* Effect.forEach(temporaryRoots, realPath)

    return roots.some((root) => root === path || within(root, path))
  })

  const mainRepository = Effect.fnUntraced(function* (project: string) {
    const dot = yield* pathInfo(fs, `${project}/.git`)

    return dot?.type === 'Directory' && (yield* matchesDirectory(catalog, fs, project))
      ? yield* repository(fs, project)
      : undefined
  })

  const createdAt = (common: string, path: string) =>
    linkedDirectory(fs, common, path).pipe(
      Effect.flatMap((admin) => fs.stat(admin)),
      Effect.map(({ birthtime }) => Option.getOrUndefined(birthtime)?.getTime()),
      Effect.orElseSucceed(() => undefined),
    )

  const candidates = Effect.fnUntraced(function* (
    { id, cwd: project }: PlacedThread,
    common: string,
    commands: ReadonlyArray<WorktreeCommand>,
  ) {
    const [main, ...linked] = yield* worktreeRegistrations(project)
    const found: Array<Worktree & { readonly named: boolean }> = []

    if (!main || registeredPath(main)[0] !== (yield* realPath(project))) {
      return found
    }

    for (const worktree of linked.flatMap(usableWorktree)) {
      const { path } = worktree
      const additions = additionsDuring(commands, yield* createdAt(common, path))
      const named = additions.some((addition) => names(worktree, addition))

      if (
        (named || additions.some(isUnnamed)) &&
        !(yield* isTemporary(path)) &&
        !(yield* reserved(path)) &&
        !(yield* followedWorktrees.includes(id, path))
      ) {
        found.push({ ...worktree, named })
      }
    }

    return found
  })

  const follow = Effect.fnUntraced(function* (
    thread: PlacedThread,
    commands: ReadonlyArray<WorktreeCommand>,
    reserveCheckout: (path: string) => Effect.Effect<void, WorkspaceError, Scope.Scope>,
  ) {
    const { id, cwd: project } = thread
    const common = yield* mainRepository(project)

    if (common === undefined) {
      return unmatched
    }

    const created = yield* Effect.forEach(commands, withRealPaths)
    const [candidate, ...others] = yield* candidates(thread, common, created)

    if (!candidate?.named || others.length > 0) {
      return unmatched
    }

    const { path, branch } = candidate

    yield* checkDestination(fs, path)

    yield* reserveCheckout(path)

    const verify = linkedHead(fs, common, path).pipe(
      Effect.flatMap((current) => (current.branch === branch ? Effect.void : conflict())),
    )

    if (!(yield* followedWorktrees.follow({ id, project, path }, verify))) {
      return { _tag: 'Deferred' } satisfies Followed
    }

    yield* observe({ ...thread, project, cwd: path })

    return { _tag: 'Moved', path } satisfies Followed
  }, Effect.scoped)

  const isLost = Effect.fnUntraced(function* ({ id, project, cwd }: PlacedThread) {
    if (
      !project ||
      project === cwd ||
      (yield* pathInfo(fs, cwd)) !== undefined ||
      !(yield* followedWorktrees.includes(id, cwd)) ||
      (yield* mainRepository(project)) === undefined
    ) {
      return false
    }

    const registered = (yield* worktreeRegistrations(project)).flatMap(registeredPath)

    return !registered.includes(cwd)
  })

  const leave = Effect.fnUntraced(function* (thread: PlacedThread) {
    const { id, project, cwd: path } = thread

    if (!project || !(yield* isLost(thread))) {
      return undefined
    }

    return (yield* followedWorktrees.leave({ id, project, path })) ? project : undefined
  })

  return { exclusive, follow, isLost, leave }
}

export type WorktreeFollowing = ReturnType<typeof makeWorktreeFollowing>
