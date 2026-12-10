import type { ToolContext, ToolFailure } from '@harness/agent-loop/tool-registry'
import { commandProcessSpan } from '@harness/contracts/server-trace'
import { Clock, Effect, Exit, Result } from 'effect'

import type { CommandExit, CommandProcess } from './command-process.ts'

const exitAttributes = (exit: CommandExit) =>
  exit._tag === 'Code' ? { exitCode: exit.code } : { signal: exit.signal }

const millis = (micros: bigint) => Number(micros) / 1000

const peakRssBytes = (maxRSS: number) =>
  globalThis.process.platform === 'linux' ? maxRSS * 1024 : maxRSS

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
        tty: launch.tty === true,
      },
    })

    const end = (exit: Exit.Exit<unknown, unknown>) =>
      span.end(clock.currentTimeNanosUnsafe(), exit)

    const record: RecordLaunch = (launched) => {
      if (Result.isFailure(launched)) {
        return end(Exit.fail(launched.failure))
      }

      const childProcess = launched.success

      span.attribute('pid', childProcess.pid)

      void childProcess.exited.then(
        (exit) => {
          const usage = childProcess.resourceUsage()

          Object.entries({
            ...exitAttributes(exit),
            ...(usage && {
              cpuUserMs: millis(usage.cpuTime.user),
              cpuSystemMs: millis(usage.cpuTime.system),
              largestPeakRssBytes: peakRssBytes(usage.maxRSS),
            }),
          }).forEach(([key, value]) => span.attribute(key, value))

          end(exit._tag === 'Code' && exit.code === 0 ? Exit.void : Exit.fail(exit))
        },
        (error: unknown) => end(Exit.die(error)),
      )
    }

    return record
  })
