import type { ToolContext, ToolFailure } from '@harness/agent-loop/tool-registry'
import { commandProcessSpan } from '@harness/contracts/server-trace'
import { Clock, Effect, Exit, Result } from 'effect'

import type { CommandExit, CommandProcess } from './command-process.ts'

const commandTextLength = 200

const exitAttributes = (exit: CommandExit) =>
  exit._tag === 'Code' ? { exitCode: exit.code } : { signal: exit.signal }

const millis = (micros: bigint) => Number(micros) / 1000

export type RecordLaunch = (launched: Result.Result<CommandProcess, ToolFailure>) => void

export const traceCommandProcess = (
  launch: { readonly cmd: string; readonly cwd: string; readonly tty?: boolean | undefined },
  context: ToolContext,
) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock

    const span = yield* Effect.makeSpan(commandProcessSpan, {
      attributes: {
        threadId: context.threadId,
        toolCallId: context.toolCallId,
        cmd: launch.cmd.slice(0, commandTextLength),
        cwd: launch.cwd,
        tty: launch.tty === true,
      },
    })

    const end = (exit: Exit.Exit<unknown, unknown>) =>
      span.end(clock.currentTimeNanosUnsafe(), exit)

    const record: RecordLaunch = (launched) => {
      if (Result.isFailure(launched)) {
        return end(Exit.fail(launched.failure))
      }

      const process = launched.success

      span.attribute('pid', process.pid)

      void process.exited.then(
        (exit) => {
          const usage = process.resourceUsage()

          Object.entries({
            ...exitAttributes(exit),
            ...(usage && {
              cpuUserMs: millis(usage.cpuTime.user),
              cpuSystemMs: millis(usage.cpuTime.system),
              largestPeakRssBytes: usage.maxRSS,
            }),
          }).forEach(([key, value]) => span.attribute(key, value))

          end(exit._tag === 'Code' && exit.code === 0 ? Exit.void : Exit.fail(exit))
        },
        (error: unknown) => end(Exit.die(error)),
      )
    }

    return record
  })
