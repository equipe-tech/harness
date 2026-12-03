import { randomBytes } from 'node:crypto'

import { defineTool } from '@harness/agent-loop/tool-registry'
import { Effect, Schema } from 'effect'

import { CommandSessions } from './command-sessions.ts'

type CommandResult = Effect.Success<ReturnType<typeof CommandSessions.Service.exec>>

const nonNegative = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
)

const maxOutput = Schema.optionalKey(
  nonNegative.annotate({
    description: 'Output token budget. Defaults to 10000 tokens; larger requests may be capped.',
  }),
)

const render = (result: CommandResult) => {
  const status =
    result._tag === 'Running'
      ? `Process running with session ID ${result.sessionId}`
      : `Process exited with code ${result.exitCode}`

  return [
    `Chunk ID: ${randomBytes(3).toString('hex')}`,
    `Wall time: ${result.wallTimeSeconds.toFixed(4)} seconds`,
    status,
    `Original token count: ${result.originalTokenCount}`,
    'Output:',
    result.output,
  ].join('\n')
}

export const makeCommandTools = Effect.gen(function* () {
  const sessions = yield* CommandSessions

  const exec = defineTool({
    name: 'exec_command',
    description: 'Runs a shell command, returning output or a session ID for ongoing interaction.',
    lockMode: 'exclusive',
    yieldOnStop: true,
    inputSchema: Schema.Struct({
      cmd: Schema.String.annotate({ description: 'Shell command to execute.' }),
      workdir: Schema.optionalKey(
        Schema.String.annotate({
          description:
            'Working directory for the command. Defaults to the thread working directory.',
        }),
      ),
      shell: Schema.optionalKey(
        Schema.String.annotate({
          description: "Shell binary to launch. Defaults to the user's shell.",
        }),
      ),
      login: Schema.optionalKey(
        Schema.Boolean.annotate({
          description: 'Request login-shell startup. Defaults to true.',
        }),
      ),
      tty: Schema.optionalKey(
        Schema.Boolean.annotate({
          description: 'True allocates a PTY for the command; false or omitted uses plain pipes.',
        }),
      ),
      yield_time_ms: Schema.optionalKey(
        nonNegative.annotate({
          description:
            'Wait before yielding output. Defaults to 10000 ms; effective range is 250-30000 ms.',
        }),
      ),
      max_output_tokens: maxOutput,
    }),
    run: (args, context, yieldRequested) =>
      Effect.map(sessions.exec(args, context, yieldRequested), render),
  })

  const write = defineTool({
    name: 'write_stdin',
    description: 'Writes characters to an existing unified exec session and returns recent output.',
    lockMode: 'exclusive',
    yieldOnStop: true,
    inputSchema: Schema.Struct({
      session_id: Schema.Int.check(
        Schema.isGreaterThan(0),
        Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
      ).annotate({
        description: 'Identifier of the running unified exec session.',
      }),
      chars: Schema.optionalKey(
        Schema.String.annotate({
          description: 'Bytes to write to stdin. Defaults to empty, which polls without writing.',
        }),
      ),
      yield_time_ms: Schema.optionalKey(
        nonNegative.annotate({
          description:
            'Wait before yielding output. Non-empty writes default to 250 ms and cap at 30000 ms; empty polls wait 5000-300000 ms.',
        }),
      ),
      max_output_tokens: maxOutput,
    }),
    run: (args, context, yieldRequested) =>
      Effect.map(sessions.write(args, context, yieldRequested), render),
  })

  return [exec, write]
})
