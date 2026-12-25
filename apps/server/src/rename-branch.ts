import { defineTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import type { CommandSessions } from '@harness/tools/command-sessions'
import { Effect, Equal, Option, Schema } from 'effect'

import { pristineBranch, remoteNames } from './automatic-branch.ts'
import type { BranchOwnership } from './automatic-branch.ts'
import { git, localBranches } from './git-checkout.ts'
import { SuggestedBranch, suggestedBranchLimit } from './workspace-name-generation.ts'
import { branchCandidates } from './worktree-allocation.ts'
import type { WorktreeReclaim } from './worktree-reclaim.ts'

type RenameSource =
  | ({ readonly _tag: 'Coordinator' } & Pick<BranchOwnership, 'owner' | 'path'>)
  | {
      readonly _tag: 'Suggestion'
      readonly provisional: BranchOwnership
      readonly withIdleCheckout: CommandSessions['Service']['withIdleCheckout']
      readonly refresh: Effect.Effect<void>
    }

const suggestedName = Effect.fnUntraced(function* (
  catalog: ThreadCatalog['Service'],
  current: BranchOwnership,
  provisional: BranchOwnership,
  name: string,
) {
  if (!Equal.equals(current, provisional)) {
    return yield* new ToolFailure({ message: 'The provisional branch changed.' })
  }

  const thread = yield* catalog.find(current.owner)

  if (
    Option.isNone(thread) ||
    thread.value.archivedAt !== null ||
    thread.value.cwd !== current.path ||
    thread.value.project !== current.project
  ) {
    return yield* new ToolFailure({ message: 'The branch owner is not active.' })
  }

  const [candidate] = yield* branchCandidates({
    automaticName: name,
    branches: yield* localBranches(current.project),
  })

  if (!candidate || !Schema.is(SuggestedBranch)(candidate.branch)) {
    return yield* new ToolFailure({ message: 'No suitable branch name is available.' })
  }

  return candidate.branch
})

const verifyCheckout = Effect.fnUntraced(function* (
  reclaim: WorktreeReclaim['Service'],
  ownership: BranchOwnership,
) {
  const { project, path, branch } = ownership

  if (
    !(yield* reclaim.linked(project, path)) ||
    (yield* git(path, ['symbolic-ref', '--quiet', 'HEAD'])) !== `refs/heads/${branch}` ||
    !(yield* pristineBranch(ownership))
  ) {
    return yield* new ToolFailure({
      message: 'Keep the current branch. It changed or has a remote.',
    })
  }
})

const moveBranch = Effect.fnUntraced(function* (
  { project, path, branch }: BranchOwnership,
  name: string,
) {
  if ((yield* remoteNames(project)).includes(name)) {
    return yield* new ToolFailure({ message: 'A remote branch already uses that name.' })
  }

  yield* git(path, ['branch', '-m', '--', branch, name])
})

const recordRename = (
  catalog: ThreadCatalog['Service'],
  reclaim: WorktreeReclaim['Service'],
  previous: BranchOwnership,
  name: string,
) => {
  const { path, token, branch } = previous

  const reconcile = Effect.gen(function* () {
    const current = yield* catalog.branches.find(path).pipe(Effect.flatMap(Effect.fromOption))
    const renamed = { ...previous, branch: name }

    yield* verifyCheckout(reclaim, renamed)

    if (Equal.equals(current, renamed)) {
      return 'Recorded' as const
    }

    if (!Equal.equals(current, previous)) {
      return 'Unknown' as const
    }

    yield* moveBranch(renamed, branch)

    return 'Restored' as const
  })

  return catalog.branches.rename(path, token, name).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        const outcome = yield* reconcile.pipe(Effect.orElseSucceed(() => 'Unknown' as const))

        if (outcome === 'Recorded') {
          return
        }

        if (outcome === 'Restored') {
          return yield* error
        }

        const message =
          'Git and the automatic branch record may disagree. Check the checkout manually.'

        yield* Effect.logError(message, { threadId: previous.owner })

        return yield* new ToolFailure({ message })
      }),
    ),
  )
}

export const renameAutomaticBranch = (
  catalog: ThreadCatalog['Service'],
  reclaim: WorktreeReclaim['Service'],
  source: RenameSource,
  requested: string,
) =>
  Effect.gen(function* () {
    const { path, owner } = source._tag === 'Suggestion' ? source.provisional : source
    const saved = yield* catalog.branches.find(path)

    if (Option.isNone(saved) || saved.value.owner !== owner) {
      return yield* new ToolFailure({
        message: 'This thread does not own an automatic branch.',
      })
    }

    const name =
      source._tag === 'Suggestion'
        ? yield* suggestedName(catalog, saved.value, source.provisional, requested)
        : requested

    yield* verifyCheckout(reclaim, saved.value)

    if (saved.value.branch === name) {
      return name
    }

    yield* moveBranch(saved.value, name).pipe(
      Effect.andThen(
        recordRename(catalog, reclaim, saved.value, name).pipe(
          Effect.ensuring(source._tag === 'Suggestion' ? source.refresh : Effect.void),
        ),
      ),
      Effect.uninterruptible,
    )

    return name
  }).pipe(
    (rename) =>
      source._tag === 'Suggestion'
        ? source
            .withIdleCheckout(source.provisional.path, rename)
            .pipe(Effect.flatMap(Effect.fromOption))
        : rename,
    Effect.mapError((error) =>
      error._tag === 'ToolFailure'
        ? error
        : new ToolFailure({
            message: 'Cannot rename this branch. Check the current name and conflicts.',
          }),
    ),
    reclaim.exclusive,
  )

export const makeRenameBranch = (
  catalog: ThreadCatalog['Service'],
  reclaim: WorktreeReclaim['Service'],
) =>
  defineTool({
    name: 'rename_branch',
    description: `Rename this automatic branch before the first commit or push. Use type/short-description with at most ${suggestedBranchLimit} characters. Coordinator only.`,
    inputSchema: Schema.Struct({ name: SuggestedBranch }),
    outputSchema: Schema.String,
    lockMode: 'exclusive',
    run: ({ name }, { workingDirectory: path, threadId }) =>
      renameAutomaticBranch(catalog, reclaim, { _tag: 'Coordinator', path, owner: threadId }, name),
  })
