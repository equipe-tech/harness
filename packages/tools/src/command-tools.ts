import { ThreadStore } from '@harness/agent-loop/thread-store'
import { compileTool, ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ToolContext } from '@harness/agent-loop/tool-registry'
import {
  BackgroundCommand,
  BackgroundCompletion,
  BackgroundLog,
} from '@harness/contracts/background-command'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Schema } from 'effect'

import { backgroundNameLimit } from './background-commands.ts'
import { CommandSessions } from './command-sessions.ts'

type CommandResult = Effect.Success<ReturnType<typeof CommandSessions.Service.exec>>

const maxOutput = Schema.optionalKey(
  Schema.Natural.annotate({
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

const BackgroundInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal('start'),
    command: Schema.NonEmptyString.check(Schema.isMaxLength(8192), Schema.isPattern(/\S/)),
    name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(backgroundNameLimit))),
    completion: Schema.optionalKey(BackgroundCompletion),
    timeout: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  }),
  Schema.Struct({ action: Schema.Literal('list') }),
  Schema.Struct({
    action: Schema.Literals(['output', 'stop']),
    id: BackgroundCommand.fields.id,
  }),
])

const metadata = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]),
)

const summary = { id: BackgroundCommand.fields.id, status: BackgroundCommand.fields.status }

const BackgroundOutput = Schema.Union([
  Schema.StructWithRest(
    Schema.Struct({
      ...summary,
      exitCode: BackgroundCommand.fields.exitCode,
      diagnostic: BackgroundCommand.fields.diagnostic,
      output: Schema.optionalKey(BackgroundLog.fields.output),
      truncated: Schema.optionalKey(BackgroundLog.fields.truncated),
    }),
    [metadata],
  ),
  Schema.Array(
    Schema.StructWithRest(
      Schema.Struct({ ...summary, name: Schema.String, lastLine: Schema.String }),
      [metadata],
    ),
  ),
])

const stoppedByRequest = ({ status, diagnostic }: BackgroundCommand) =>
  status === 'stopped' || (status === 'stopping' && diagnostic === undefined)

const toOutput = (result: CommandResult): typeof CommandOutput.Type => ({
  wall_time_seconds: result.wallTimeSeconds,
  original_token_count: result.originalTokenCount,
  truncated_tokens: result.truncatedTokens,
  output: result.output,
  ...(result._tag === 'Running'
    ? { session_id: result.sessionId }
    : { exit_code: result.exitCode }),
})

const execTool = compileTool({
  name: 'exec_command',
  description:
    'Run a shell command. For CI, deploys, and other long waits, see background_command. Use stream_stdin or tty for input. Poll result.session_id with write_stdin. Jobs started with & end when the shell exits.',
  lockMode: 'exclusive',
  yieldOnStop: true,
  outputSchema: CommandOutput,
  inputSchema: Schema.Struct({
    cmd: Schema.String.annotate({ description: 'Shell command to execute.' }),
    workdir: Schema.optionalKey(
      Schema.String.annotate({
        description: 'Working directory for the command. Defaults to the thread working directory.',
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
      Schema.Natural.annotate({
        description:
          'Wait before yielding output. Defaults to 10000 ms; effective range is 250-30000 ms.',
      }),
    ),
    max_output_tokens: maxOutput,
  }),
})

const writeTool = compileTool({
  name: 'write_stdin',
  description:
    'Write to a session started with stream_stdin or tty. Omit chars to poll any session. Send U+0003 to interrupt a job.',
  lockMode: ({ chars }) => (chars ? 'exclusive' : 'none'),
  yieldOnStop: true,
  outputSchema: CommandOutput,
  inputSchema: Schema.Struct({
    session_id: Schema.Int.check(Schema.isGreaterThan(0)).annotate({
      description: 'Identifier returned by exec_command for the running command session.',
    }),
    chars: Schema.optionalKey(
      Schema.String.annotate({
        description:
          'Characters to write to stdin. Empty polls without writing. To send Ctrl-C, pass the single character U+0003, not the six literal characters \\u0003.',
      }),
    ),
    yield_time_ms: Schema.optionalKey(
      Schema.Natural.annotate({
        description:
          'Wait before yielding output. Non-empty writes default to 250 ms and cap at 30000 ms; empty polls wait 5000-300000 ms.',
      }),
    ),
    max_output_tokens: maxOutput,
  }),
})

const backgroundCommandTool = compileTool({
  name: 'background_command',
  description:
    'Run across turns without stdin. Timeout in seconds. Default notify, which does not wake you. For CI, deploys, and other long waits, a coordinator sets completion resume and a timeout, then ends its turn. Harness then wakes it on exit, but not if the command is stopped or a later run fails or is cancelled. Workers cannot use resume. Output snapshots the last 50 KiB/2000 lines.',
  inputSchema: BackgroundInput,
  outputSchema: BackgroundOutput,
  lockMode: ({ action }) => (action === 'start' || action === 'stop' ? 'exclusive' : 'none'),
  yieldOnStop: true,
})

const resumeNotice =
  'Finish any independent work, then end your turn. Do not poll. Harness wakes you when this command exits, but not if the command is stopped or a later run fails or is cancelled.'

const workerResume = new ToolFailure({
  message:
    'Harness does not wake a worker, so completion "resume" is not available. Run the command with exec_command and collect it with write_stdin in this turn.',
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

  const exec = execTool.bind((args, context, stop) =>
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
  )

  const write = writeTool.bind((args, context, stop) =>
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
  )

  const background = sessions.background

  const forgetWait = (threadId: ThreadId, id: number) =>
    store
      .acknowledgeWait(threadId, id)
      .pipe(
        Effect.mapError(
          () => new ToolFailure({ message: 'Could not record that the wait ended.' }),
        ),
      )

  const hasBackgroundExit = Effect.fnUntraced(function* (threadId: ThreadId, id: number) {
    if (background.exits.get(threadId)?.has(id)) {
      return true
    }

    const events = yield* store
      .read(threadId)
      .pipe(
        Effect.mapError(() => new ToolFailure({ message: 'Could not read the thread events.' })),
      )

    const session = events.findLast(
      (event) =>
        (event._tag === 'CommandSessionOpened' || event._tag === 'CommandSessionClosed') &&
        event.sessionId === id,
    )

    return (
      session?._tag === 'CommandSessionClosed' &&
      session.reason === 'Exited' &&
      session.background !== undefined
    )
  })

  const backgroundCommand = backgroundCommandTool.bind((args, context, stop) => {
    const { threadId, runId } = context

    if (args.action === 'start') {
      if (args.completion === 'resume' && context.worker) {
        return workerResume
      }

      const start = sessions.startBackground(
        args,
        context,
        (command) =>
          record(context, {
            _tag: 'CommandSessionOpened',
            runId,
            sessionId: command.id,
            background: command,
          }).pipe(Effect.asVoid),
        stop,
      )

      return args.completion === 'resume'
        ? Effect.map(start, (command) => ({ ...command, next: resumeNotice }))
        : start
    }

    const invoke = () =>
      Effect.gen(function* () {
        if (args.action === 'list') {
          return background.list(threadId)
        }

        const { id } = args
        const unknown = new ToolFailure({ message: `Unknown background command ID ${id}.` })

        if (args.action === 'stop') {
          const command = background.stop(threadId, id) ?? (yield* unknown)

          if (stoppedByRequest(command)) {
            yield* forgetWait(threadId, id)
          }

          return command
        }

        const command = background.list(threadId).find((entry) => entry.id === id)
        const log = background.log(threadId, id)

        if (!command || !log) {
          if (yield* hasBackgroundExit(threadId, id)) {
            return yield* new ToolFailure({
              message: `The log for background command ID ${id} has expired.`,
            })
          }

          return yield* unknown
        }

        if (command.finishedAt !== undefined) {
          yield* forgetWait(threadId, id)

          background.acknowledge(threadId, id)
        }

        return { ...command, ...log }
      })

    return stop ? stop.commit(invoke) : invoke()
  })

  return [exec, write, backgroundCommand]
})
