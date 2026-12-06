#!/usr/bin/env bun
import { BunServices } from '@effect/platform-bun'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { attachmentCountLimit } from '@harness/contracts/input-attachment'
import { threadInputLength, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ModelChoice, ThreadDetail } from '@harness/contracts/workspace-rpc'
import { selectModelSettings } from '@harness/thread-runtime/thread-settings'
import type { ThreadSettings } from '@harness/thread-runtime/thread-settings'
import { Deferred, Effect, Exit, Option, Schema } from 'effect'
import { Argument, Command, Flag } from 'effect/cli'

import { uploadPaths } from './cli-attachments.ts'
import { explainThreadErrors, ServerClient, workspaceErrorMessage } from './server-client.ts'
import { serverCommand } from './server-command.ts'
import { CommandError, reportError } from './terminal-output.ts'
import { followThread } from './thread-session.ts'
import type { ThreadSession } from './thread-session.ts'

type SettingsFlags = { readonly [K in keyof ThreadSettings]: Option.Option<ThreadSettings[K]> }

type ThreadArguments = SettingsFlags & {
  readonly prompt: Option.Option<string>
  readonly thread: Option.Option<string>
  readonly attach: ReadonlyArray<string>
}

const parameters = {
  prompt: Argument.String('prompt').pipe(Argument.optional),
  attach: Flag.String('attach').pipe(
    Flag.atMost(attachmentCountLimit),
    Flag.withDescription('Attach an image by path. Repeat to attach more images.'),
  ),
  thread: Flag.String('thread').pipe(Flag.optional, Flag.withDescription('Resume a thread by id.')),
  model: Flag.String('model').pipe(Flag.optional, Flag.withDescription('Model ID.')),
  thinking: Flag.String('thinking').pipe(Flag.optional, Flag.withDescription('Thinking level.')),
  speed: Flag.String('speed').pipe(Flag.optional, Flag.withDescription('Model speed.')),
  toolMode: Flag.Literals('tool-mode', ['code', 'direct']).pipe(
    Flag.optional,
    Flag.withDescription('Tool mode.'),
  ),
}

const selectSettings = (
  models: ReadonlyArray<ModelChoice>,
  saved: Pick<ThreadSettings, 'model' | 'thinking' | 'speed'>,
  flags: SettingsFlags,
) =>
  selectModelSettings(models, {
    model: Option.getOrElse(flags.model, () => saved.model),
    thinking: Option.getOrElse(flags.thinking, () => saved.thinking),
    speed: Option.getOrElse(flags.speed, () => saved.speed),
  }).pipe(
    Effect.map((selection) => ({
      ...selection,
      ...Option.match(flags.toolMode, {
        onNone: () => ({}),
        onSome: (toolMode) => ({ toolMode }),
      }),
      imageInput: models.some(({ id, imageInput }) => id === selection.model && imageInput),
    })),
  )

const changesSettings = ({ model, thinking, speed, toolMode }: SettingsFlags) =>
  [model, thinking, speed, toolMode].some(Option.isSome)

const interruptSignal = Effect.acquireRelease(
  Effect.sync(() => {
    const signal = Deferred.makeUnsafe<void>()

    const interrupt = () => {
      if (process.exitCode === 130) {
        process.exit(130)
      }

      process.exitCode = 130

      Effect.runSync(Deferred.succeed(signal, undefined))
    }

    process.on('SIGINT', interrupt)

    return { signal, interrupt }
  }),
  ({ interrupt }) =>
    Effect.sync(() => {
      process.off('SIGINT', interrupt)
    }),
)

const createThread = Effect.fnUntraced(function* (args: ThreadArguments, text: string) {
  const server = yield* ServerClient
  const chat = yield* server.GetNewChat()
  const { imageInput, ...settings } = yield* selectSettings(chat.models, chat, args)
  const attachmentIds = yield* uploadPaths(args.attach, imageInput)
  const project = yield* server.AddProject({ path: process.cwd() })
  const inputId = InputId.make(crypto.randomUUID())

  const id = yield* server.CreateThread({
    ...settings,
    inputId,
    text,
    attachmentIds,
    project: project.path,
    checkout: { _tag: 'Current' },
  })

  return { id, cwd: project.path, after: 0, inputId, runId: undefined } satisfies ThreadSession
})

const namedSettings = ({ model, thinking, speed, toolMode }: SettingsFlags) => ({
  ...Option.match(model, { onNone: () => ({}), onSome: (value) => ({ model: value }) }),
  ...Option.match(thinking, { onNone: () => ({}), onSome: (value) => ({ thinking: value }) }),
  ...Option.match(speed, { onNone: () => ({}), onSome: (value) => ({ speed: value }) }),
  ...Option.match(toolMode, { onNone: () => ({}), onSome: (value) => ({ toolMode: value }) }),
})

const requestSettings = Effect.fnUntraced(function* (detail: ThreadDetail, flags: SettingsFlags) {
  if (!changesSettings(flags)) {
    return { imageInput: detail.imageInput === true, save: Effect.void }
  }

  const server = yield* ServerClient
  const { models } = yield* server.GetNewChat()
  const { imageInput } = yield* selectSettings(models, detail, flags)

  return {
    imageInput,
    save: server.UpdateThreadSettings({ id: detail.id, ...namedSettings(flags) }),
  }
})

const resumeThread = Effect.fnUntraced(function* (
  args: ThreadArguments,
  thread: string,
  text: Option.Option<string>,
) {
  const server = yield* ServerClient

  const id = yield* Schema.decodeUnknownEffect(ThreadId)(thread).pipe(
    Effect.mapError(() => new CommandError({ message: '--thread must not be empty.' })),
  )

  const detail = yield* server.GetThread({ id }).pipe(
    Effect.catchIf(
      (error) => error._tag === 'WorkspaceError' && error.reason === 'NotFound',
      () =>
        Effect.fail(new CommandError({ message: `No thread found for ${JSON.stringify(id)}.` })),
    ),
  )

  return yield* Effect.gen(function* () {
    if (args.attach.length > 0 && detail.pendingQuestion) {
      return yield* new WorkspaceError({ reason: 'QuestionAttachmentsUnsupported' })
    }

    const settings = yield* requestSettings(detail, args)
    const attachmentIds = yield* uploadPaths(args.attach, settings.imageInput)

    yield* settings.save

    const session = { id, cwd: detail.cwd, after: detail.sequence }

    if (Option.isNone(text)) {
      return { ...session, inputId: undefined, runId: detail.runId } satisfies ThreadSession
    }

    const inputId = InputId.make(crypto.randomUUID())

    yield* server.SubmitThreadInput({ id, inputId, text: text.value, attachmentIds })

    return { ...session, inputId, runId: undefined } satisfies ThreadSession
  }).pipe(explainThreadErrors(detail.cwd))
})

const validPrompt = (args: ThreadArguments) => {
  const text = args.prompt

  if (Option.isSome(text) && !text.value.trim()) {
    return Effect.fail(new CommandError({ message: 'The prompt must not be empty.' }))
  }

  if (Option.isSome(text) && text.value.length > threadInputLength) {
    return Effect.fail(
      new CommandError({ message: `The prompt exceeds ${threadInputLength} characters.` }),
    )
  }

  if (Option.isNone(text) && args.attach.length > 0) {
    return Effect.fail(new CommandError({ message: 'Supply a prompt with --attach.' }))
  }

  return Effect.succeed(text)
}

const validRequest = Effect.fnUntraced(function* (args: ThreadArguments) {
  const text = yield* validPrompt(args)

  if (Option.isNone(text) && Option.isNone(args.thread)) {
    return yield* new CommandError({ message: 'Supply a prompt or --thread <id>.' })
  }

  return { text, thread: args.thread }
})

const openThread = (
  args: ThreadArguments,
  request: Effect.Success<ReturnType<typeof validRequest>>,
) =>
  Option.match(request.thread, {
    onSome: (thread) => resumeThread(args, thread, request.text),
    onNone: () => createThread(args, Option.getOrThrow(request.text)),
  })

const run = Command.make('harness', parameters, (args) =>
  Effect.gen(function* () {
    const request = yield* validRequest(args)
    const { signal } = yield* interruptSignal

    yield* Effect.gen(function* () {
      yield* followThread(yield* openThread(args, request), signal)
    }).pipe(Effect.provide(ServerClient.layer))
  }).pipe(
    Effect.scoped,
    Effect.catchTags({
      CommandError: ({ message }) => Effect.sync(() => reportError(message)),
      WorkspaceError: (error) => Effect.sync(() => reportError(workspaceErrorMessage(error))),
      InvalidModelSelection: ({ field, value, choices }) =>
        Effect.sync(() =>
          reportError(
            `Invalid --${field} ${JSON.stringify(value)}. Valid values: ${choices.join(', ')}.`,
          ),
        ),
      ThreadSettingsError: ({ reason }) =>
        Effect.sync(() =>
          reportError(
            reason === 'OpenRun'
              ? 'Cannot change --model, --thinking, --speed, or --tool-mode while the thread has an open run.'
              : workspaceErrorMessage({ reason: 'InvalidSettings' }),
          ),
        ),
      UntrustedServerFile: ({ path }) =>
        Effect.sync(() =>
          reportError(
            `Harness does not trust ${JSON.stringify(path)}. Another user owns the file or can change it.`,
          ),
        ),
      ServerNotRunning: () =>
        Effect.sync(() =>
          reportError('The Harness server is not running. Start it with `harness server`.'),
        ),
      RpcClientError: () =>
        Effect.sync(() => reportError('Lost the connection to the Harness server.')),
    }),
  ),
).pipe(Command.withDescription('Run or resume a Harness thread.'))

const command = run.pipe(Command.withSubcommands([serverCommand]))

const exit = await Effect.runPromiseExit(
  Command.runWith(command, { version: '0.1.0' })(process.argv.slice(2)).pipe(
    Effect.provide(BunServices.layer),
  ),
)

if (Exit.isFailure(exit)) {
  if (exit.cause.reasons.some((reason) => reason._tag === 'Die')) {
    reportError('Harness stopped unexpectedly.')
  }

  process.exitCode ??= 1
}
