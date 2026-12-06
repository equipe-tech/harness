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

const toOutput = (result: CommandResult) => ({
  chunk_id: crypto.getRandomValues(new Uint8Array(3)).toHex(),
  wall_time_seconds: result.wallTimeSeconds,
  original_token_count: result.originalTokenCount,
  truncated_tokens: result.truncatedTokens,
  output: result.output,
  ...(result._tag === 'Running'
    ? { session_id: result.sessionId }
    : { exit_code: result.exitCode }),
})

const render = (result: ReturnType<typeof toOutput>) => {
  const status =
    'session_id' in result
      ? `Process running with session ID ${result.session_id}`
      : `Process exited with code ${result.exit_code}`

  return [
    `Chunk ID: ${result.chunk_id}`,
    `Wall time: ${result.wall_time_seconds.toFixed(4)} seconds`,
    status,
    `Original token count: ${result.original_token_count}`,
    'Output:',
    result.output,
  ].join('\n')
}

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
      'Runs a shell command and returns output. If it is still running, pass result.session_id to write_stdin. Background jobs started with & end when the shell exits. Run a long-lived server in its own command session.',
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
          description:
            "Defaults to the user's shell. Supports sh, bash, zsh, dash, ksh, and fish. Other shells fall back to /bin/sh.",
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
    renderDirect: render,
  })

  const write = defineTool({
    name: 'write_stdin',
    description:
      'Writes characters to a command session. Omit chars or pass an empty string to poll for unread output. Send U+0003 to interrupt a PTY job.',
    lockMode: ({ chars }) => (chars ? 'exclusive' : 'none'),
    yieldOnStop: true,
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
    renderDirect: render,
  })

  return [exec, write]
})
