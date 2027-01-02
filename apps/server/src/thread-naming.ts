import type { CreateThread } from '@harness/contracts/workspace-rpc'
import type { InputHandoff, RunObserver } from '@harness/thread-runtime/run-observation'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, FiberSet } from 'effect'
import type { FileSystem } from 'effect'

import type { BranchOwnership } from './automatic-branch.ts'
import { renameAutomaticBranch } from './rename-branch.ts'
import { invokedSkills } from './skills.ts'
import type { SkillListing } from './skills.ts'
import type { ThreadChanges } from './thread-changes.ts'
import type { ThreadExecution } from './thread-execution.ts'
import { namingInputLimit } from './workspace-name-generation.ts'
import type { NamingRequest } from './workspace-name-generation.ts'
import type { WorktreeReclaim } from './worktree-reclaim.ts'

export type NameSuggestion = (request: NamingRequest) => Effect.Effect<string | null>

export const automaticBranchName =
  (
    catalog: ThreadCatalog['Service'],
    reclaim: WorktreeReclaim['Service'],
    { changes, withIdleCheckout }: Pick<ThreadExecution['Service'], 'changes' | 'withIdleCheckout'>,
    fs: FileSystem.FileSystem,
    suggest: NameSuggestion,
  ) =>
  (provisional: BranchOwnership, { project, text, model, account }: CreateThread) =>
    Effect.gen(function* () {
      const name = yield* suggest({ kind: 'branch', text, cwd: project, model, account })

      if (name === null) {
        return
      }

      const refresh = Effect.gen(function* () {
        changes.publish(provisional.owner, 'Branch')

        const { path } = provisional
        const real = yield* fs.realPath(path).pipe(Effect.orElseSucceed(() => path))
        const users = yield* catalog.archives.worktreeUsers(path, real)

        for (const { id, cwd } of users) {
          if (id !== provisional.owner && (cwd === path || cwd === real)) {
            changes.publish(id, 'Branch')
          }
        }
      }).pipe(Effect.catch(() => Effect.logWarning('Could not notify shared checkout watchers.')))

      yield* renameAutomaticBranch(
        catalog,
        reclaim,
        { _tag: 'Suggestion', provisional, withIdleCheckout, refresh },
        name,
      )
    }).pipe(Effect.ignore)

export const automaticThreadTitle =
  (
    organization: ThreadCatalog['Service']['organization'],
    suggest: NameSuggestion,
    skillsAt: (cwd: string) => SkillListing,
  ) =>
  ({ threadId: id, sequence, model, account }: InputHandoff) =>
    Effect.gen(function* () {
      const input = yield* organization.firstTitleInput(id, sequence)

      if (!input?.text.trim()) {
        return false
      }

      const { cwd, text } = input
      const skills = invokedSkills(skillsAt(cwd), input, namingInputLimit)
      const title = yield* suggest({ kind: 'title', cwd, model, account, text, skills })

      return title ? yield* organization.setAutomaticTitle(id, title) : false
    }).pipe(Effect.orElseSucceed(() => false))

export const makeTitleObserver = Effect.fnUntraced(function* (
  changes: ThreadChanges,
  titleOnHandoff?: ReturnType<typeof automaticThreadTitle>,
) {
  const fork = yield* FiberSet.makeRuntime()

  const observe: RunObserver['Service'] = (output) => {
    if (!titleOnHandoff || output._tag !== 'InputHandoff') {
      return
    }

    fork(
      Effect.gen(function* () {
        yield* Effect.yieldNow

        if (yield* titleOnHandoff(output)) {
          changes.publish(output.threadId, 'Interactive')
        }
      }),
    )
  }

  return observe
})
