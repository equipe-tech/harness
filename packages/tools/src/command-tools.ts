import { ThreadStore } from '@harness/agent-loop/thread-store'
import { defineTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ToolContext } from '@harness/agent-loop/tool-registry'
import type { ThreadEventData } from '@harness/contracts/thread-event'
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

const CommandOutput = Schema.Struct({
  wall_time_seconds: Schema.Finite,
  original_token_count: Schema.Int,
  truncated_tokens: Schema.Int,
  output: Schema.String,
  session_id: Schema.optionalKey(Schema.Int),
  exit_code: Schema.optionalKey(Schema.Int),
})

const toOutput = (result: CommandResult): typeof CommandOutput.Type => ({
  wall_time_seconds: result.wallTimeSeconds,
  original_token_count: result.originalTokenCount,
  truncated_tokens: result.truncatedTokens,
  output: result.output,
  ...(result._tag === 'Running'
    ? { session_id: result.sessionId }
    : { exit_code: result.exitCode }),
})

export const makeCommandTools = Effect.gen(function* () {
  const sessions = yield* CommandSessions
  const store = yield* ThreadStore

  const record = (
    { threadId }: ToolContext,
    event: Extract<ThreadEventData, { _tag: 'CommandSessionOpened' | 'CommandSessionClosed' }>,
  ) =>
    store
      .append(threadId, event)
      .pipe(
        Effect.mapError(
          () => new ToolFailure({ message: 'Could not record the command session.' }),
        ),
      )

  const exec = defineTool({
    name: 'exec_command',
    description:
      'Run a shell command. Use stream_stdin or tty for input. Poll result.session_id with write_stdin. Jobs started with & end when the shell exits.',
    lockMode: 'exclusive',
    yieldOnStop: true,
    outputSchema: CommandOutput,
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
          description:
            "Defaults to the user's shell when it is sh, bash, zsh, dash, or ksh, else /bin/sh without login startup. Also accepts fish. Other shells fall back to /bin/sh.",
        }),
      ),
      login: Schema.optionalKey(
        Schema.Boolean.annotate({
          description:
            'Request login-shell startup. Defaults to true, except for the /bin/sh that replaces an unsupported user shell.',
        }),
      ),
      stream_stdin: Schema.optionalKey(
        Schema.Boolean.annotate({
          description: 'Keep stdin open for write_stdin. Defaults to closed unless tty is true.',
        }),
      ),
      tty: Schema.optionalKey(
        Schema.Boolean.annotate({
          description: 'Allocate a PTY with interactive input. Defaults to false.',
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
    run: (args, context, stop) =>
      sessions.exec(args, context, stop).pipe(
        Effect.tap((result) =>
          result._tag === 'Running'
            ? record(context, {
                _tag: 'CommandSessionOpened',
                runId: context.runId,
                sessionId: result.sessionId,
              })
            : Effect.void,
        ),
        Effect.map(toOutput),
      ),
  })

  const write = defineTool({
    name: 'write_stdin',
    description:
      'Write to a session started with stream_stdin or tty. Omit chars to poll any session. Send U+0003 to interrupt a job.',
    lockMode: ({ chars }) => (chars ? 'exclusive' : 'none'),
    yieldOnStop: true,
    outputSchema: CommandOutput,
    inputSchema: Schema.Struct({
      session_id: Schema.Int.check(
        Schema.isGreaterThan(0),
        Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
      ).annotate({
        description: 'Identifier returned by exec_command for the running command session.',
      }),
      chars: Schema.optionalKey(
        Schema.String.annotate({
          description:
            'Characters to write to stdin. Empty polls without writing. To send Ctrl-C, pass the single character U+0003, not the six literal characters \\u0003.',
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
    run: (args, context, stop) =>
      sessions.write(args, context, stop).pipe(
        Effect.tap((result) =>
          result._tag === 'Exited'
            ? record(context, {
                _tag: 'CommandSessionClosed',
                runId: context.runId,
                sessionId: args.session_id,
                reason: 'Exited',
              })
            : Effect.void,
        ),
        Effect.map(toOutput),
      ),
  })

  return [exec, write]
})
