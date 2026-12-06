import { open } from 'node:fs/promises'

import { BunFileSystem } from '@effect/platform-bun'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Layer } from 'effect'

import { makeApplyPatchWithCommit } from './apply-patch.ts'
import { FileMutationLocks } from './file-mutation-locks.ts'
import { commitPatch } from './patch-files/patch-commit.ts'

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
  failsAtSecondFile.pipe(
    Effect.flatMap((tool) => tool.prepare({ input: patch })),
    Effect.flatMap((invoke) =>
      invoke.run({
        workingDirectory: cwd,
        threadId: ThreadId.make('holder'),
        runId: RunId.make('run'),
        toolCallId: ToolCallId.make('patch'),
      }),
    ),
    Effect.result,
    Effect.provide(
      FileMutationLocks.layerDirectory(lockDirectory).pipe(Layer.provide(BunFileSystem.layer)),
    ),
  ),
)
