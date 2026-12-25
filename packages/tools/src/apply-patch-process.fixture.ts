import { open } from 'node:fs/promises'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, Layer } from 'effect'

import { makeApplyPatchWithCommit } from './apply-patch.ts'
import { FileMutationLocks } from './file-mutation-locks.ts'
import { commitPatch } from './patch-files/patch-commit.ts'
import { invokePatch } from './patch-invocation.test-utils.ts'

const [cwd, lockDirectory] = Bun.argv.slice(2)

if (cwd === undefined || lockDirectory === undefined) {
  throw new Error('Expected a working directory and a lock directory')
}

const failsAtSecondFile = makeApplyPatchWithCommit((plan) =>
  commitPatch(plan, async (path, flags, mode) => {
    if (typeof path === 'string' && path.endsWith('/second')) {
      await Bun.write(Bun.stdout, 'ready\n')

      await Bun.stdin.text()

      throw new Error('Fixture failure')
    }

    return open(path, flags, mode)
  }),
)

const patch = [
  '*** Begin Patch',
  '*** Update File: first',
  '@@',
  '-old',
  '+new',
  '*** Update File: second',
  '@@',
  '-old',
  '+new',
  '*** End Patch',
].join('\n')

await Effect.runPromise(
  invokePatch(patch, cwd, failsAtSecondFile).pipe(
    Effect.provide(
      FileMutationLocks.layerDirectory(lockDirectory).pipe(Layer.provide(BunFileSystem.layer)),
    ),
  ),
)
