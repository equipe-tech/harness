import { defineTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, Option, Schema } from 'effect'

import { pristineBranch, remoteNames } from './automatic-branch.ts'
import { git } from './git-checkout.ts'
import { SuggestedBranch } from './workspace-name-generation.ts'
import type { WorktreeReclaim } from './worktree-reclaim.ts'

export const makeRenameBranch = (
  catalog: ThreadCatalog['Service'],
  reclaim: WorktreeReclaim['Service'],
) =>
  defineTool({
    name: 'rename_branch',
    description: 'Rename this automatic branch before committing. Coordinator only.',
    inputSchema: Schema.Struct({ name: SuggestedBranch }),
    outputSchema: Schema.String,
    lockMode: 'exclusive',
    run: ({ name }, { workingDirectory: path, threadId }) =>
      Effect.gen(function* () {
        const saved = yield* catalog.branches.find(path)

        if (Option.isNone(saved) || saved.value.owner !== threadId) {
          return yield* new ToolFailure({
            message: 'This thread does not own an automatic branch.',
          })
        }

        const { branch, project, token } = saved.value

        if (
          !(yield* reclaim.linked(project, path)) ||
          (yield* git(path, ['symbolic-ref', '--quiet', 'HEAD'])) !== `refs/heads/${branch}` ||
          !(yield* pristineBranch(saved.value))
        ) {
          return yield* new ToolFailure({
            message: 'Keep the current branch. It changed or has a remote.',
          })
        }

        if (branch === name) {
          return name
        }

        if ((yield* remoteNames(project)).includes(name)) {
          return yield* new ToolFailure({ message: 'A remote branch already uses that name.' })
        }

        yield* git(path, ['branch', '-m', '--', branch, name])

        yield* catalog.branches.rename(path, token, name)

        return name
      }).pipe(
        Effect.mapError((error) =>
          error._tag === 'ToolFailure'
            ? error
            : new ToolFailure({
                message: 'Cannot rename this branch. Check the current name and conflicts.',
              }),
        ),
        Effect.uninterruptible,
        reclaim.exclusive,
      ),
  })
