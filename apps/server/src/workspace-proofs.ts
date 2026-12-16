import type { Workspace, workspaceProof } from '@harness/contracts/workspace-sync'
import { Duration, Effect, Exit, Option, Semaphore } from 'effect'

export const makeWorkspaceProofs = Effect.fnUntraced(function* (digest: typeof workspaceProof) {
  const permit = yield* Semaphore.make(1)
  const proofs = new WeakMap<Workspace['threads'], Effect.Effect<Option.Option<string>>>()

  return Effect.fnUntraced(function* (workspace: Workspace) {
    const cached = proofs.get(workspace.threads)

    if (cached) {
      return yield* cached
    }

    const proof = yield* Effect.suspend(() => digest(workspace)).pipe(
      Effect.uninterruptible,
      permit.withPermitsIfAvailable(1),
      Effect.cachedWithTTL((exit) =>
        Exit.isSuccess(exit) && Option.isSome(exit.value) ? Duration.infinity : 0,
      ),
    )

    return yield* proofs.getOrInsert(workspace.threads, proof)
  })
})
