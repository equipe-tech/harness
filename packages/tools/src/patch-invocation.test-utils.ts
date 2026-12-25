import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { makeApplyPatch } from './apply-patch.ts'

export const invokePatch = (patch: string, workingDirectory: string, tool = makeApplyPatch) =>
  tool.pipe(
    Effect.flatMap((tool) => tool.prepare({ input: patch })),
    Effect.flatMap((invoke) =>
      invoke.run({
        workingDirectory,
        threadId: ThreadId.make('patch-thread'),
        runId: RunId.make('run'),
        toolCallId: ToolCallId.make('patch'),
      }),
    ),
    Effect.result,
  )
