import { ToolFailure } from '@harness/agent-loop/tool-registry'
import { Effect } from 'effect'
import type { Result, Semaphore } from 'effect'

import { exitCode } from './command-process.ts'
import type { CommandProcess } from './command-process.ts'

const outputLimit = 2000

export type CheckOptions = {
  readonly syntaxOnly?: boolean
  readonly verify?: Effect.Effect<void, ToolFailure>
}

export type CheckResult = { readonly exitCode: number; readonly output: string }

export const runCheck = (
  launch: (append: (text: string) => void) => Result.Result<CommandProcess, ToolFailure>,
  settled: (process: CommandProcess) => void,
  gate: Semaphore.Semaphore,
): Effect.Effect<CheckResult, ToolFailure> =>
  Effect.suspend(() => {
    let output = ''

    return Effect.acquireUseRelease(
      gate.withPermit(
        Effect.suspend(() =>
          Effect.fromResult(
            launch((text) => {
              output = (output + text).slice(-outputLimit)
            }),
          ),
        ),
      ),
      ({ exited }) =>
        Effect.map(
          Effect.tryPromise({
            try: () => exited,
            catch: () => new ToolFailure({ message: 'Could not collect the output of the check.' }),
          }),
          (exit) => ({ exitCode: exitCode(exit), output: output.trim() }),
        ),
      (process) =>
        Effect.promise(async () => {
          process.kill()

          await process.exited.catch(() => undefined)

          settled(process)
        }),
    )
  })
