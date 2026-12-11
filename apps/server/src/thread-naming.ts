import type { CreateThread } from '@harness/contracts/workspace-rpc'
import type { InputHandoff, RunObserver } from '@harness/thread-runtime/run-observation'
import type { ThreadCatalog } from '@harness/thread-runtime/thread-runtime'
import { Effect, FiberSet } from 'effect'

import { provisionalBranch, worktreeSlug } from './git-checkout.ts'
import type { ThreadChanges } from './thread-changes.ts'
import type { suggestWorkspaceName } from './workspace-naming.ts'

export type ProjectNameSuggestion = (
  project: string,
  request: Parameters<typeof suggestWorkspaceName>[0],
) => Effect.Effect<string | null>

export const namedCheckout = Effect.fnUntraced(function* (
  { checkout, project, text, model, account, inputId }: CreateThread,
  suggest?: ProjectNameSuggestion,
) {
  if (checkout._tag !== 'NewWorktree') {
    return checkout
  }

  const semanticName =
    checkout.name === undefined && suggest && text.trim()
      ? yield* suggest(project, { kind: 'branch', text, cwd: project, model, account })
      : null

  return {
    ...checkout,
    semanticName,
    fallback: provisionalBranch(inputId),
    messageSlug: worktreeSlug(text, inputId),
  }
})

export const automaticThreadTitle =
  (organization: ThreadCatalog['Service']['organization'], suggest: ProjectNameSuggestion) =>
  ({ threadId: id, sequence, model, account }: InputHandoff) =>
    Effect.gen(function* () {
      const input = yield* organization.firstTitleInput(id, sequence)

      if (!input?.text.trim()) {
        return false
      }

      const { project, cwd, text } = input
      const title = yield* suggest(project, { kind: 'title', cwd, model, account, text })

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
          changes.publish(output.threadId, 'Durable')
        }
      }),
    )
  }

  return observe
})
