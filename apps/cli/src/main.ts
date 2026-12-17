#!/usr/bin/env bun
import { BunServices } from '@effect/platform-bun'
import { matchAccount, selectModelSettings } from '@harness/agent-loop/model-provider'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { attachmentCountLimit } from '@harness/contracts/input-attachment'
import type { AccountChoice } from '@harness/contracts/provider-account'
import type { ThreadSettings } from '@harness/contracts/thread-settings'
import {
  hasInputContent,
  threadInputLength,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import type { ModelChoice, ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Exit, Option, Schema } from 'effect'
import { Argument, Command, Flag } from 'effect/cli'

import { uploadPaths } from './cli-attachments.ts'
import { openCommand } from './open-command.ts'
import {
  explainThreadErrors,
  ServerClient,
  serverFileErrors,
  workspaceErrorMessage,
} from './server-client.ts'
import { serverCommand } from './server-command.ts'
import { serviceCommand } from './service-command.ts'
import { terminalInline } from './terminal-inline.ts'
import { CommandError, reportError, writeStatus } from './terminal-output.ts'
import { followThread } from './thread-session.ts'
import type { ThreadSession } from './thread-session.ts'
import { traceCommand } from './trace-command.ts'

type SettingsFlags = { readonly [K in keyof ThreadSettings]: Option.Option<ThreadSettings[K]> }

type ThreadArguments = SettingsFlags & {
  readonly account: Option.Option<string>
  readonly prompt: Option.Option<string>
  readonly steer: boolean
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
  steer: Flag.Boolean('steer').pipe(
    Flag.withOptionalValue('true'),
    Flag.withoutNegation,
    Flag.withDefault(false),
    Flag.withDescription('Queue feedback for a running --thread and exit without following it.'),
  ),
  model: Flag.String('model').pipe(Flag.optional, Flag.withDescription('Model ID.')),
  thinking: Flag.String('thinking').pipe(Flag.optional, Flag.withDescription('Thinking level.')),
  speed: Flag.String('speed').pipe(Flag.optional, Flag.withDescription('Model speed.')),
  account: Flag.String('account').pipe(
    Flag.optional,
    Flag.withDescription('Provider account email or ID, or auto to let Harness choose.'),
  ),
}

const automaticAccount = 'auto'

const selectAccount = (
  accounts: ReadonlyArray<AccountChoice>,
  models: ReadonlyArray<ModelChoice>,
  model: string,
  flag: Option.Option<string>,
): Effect.Effect<string | null | undefined, CommandError> => {
  if (Option.isNone(flag)) {
    return Effect.succeed(undefined)
  }

  const wanted = flag.value.trim()

  if (wanted.toLowerCase() === automaticAccount) {
    return Effect.succeed(null)
  }

  const provider = models.find(({ id }) => id === model)?.provider
  const connected = accounts.filter((account) => account.provider === provider)

  const match = matchAccount(connected, wanted)

  switch (match._tag) {
    case 'Found':
      return Effect.succeed(match.account.id)
    case 'Ambiguous':
      return Effect.fail(
        new CommandError({
          message: `--account ${JSON.stringify(wanted)} matches several accounts. Pass one of these IDs: ${match.accounts.map(({ id }) => id).join(', ')}.`,
        }),
      )
    case 'Missing':
      return Effect.fail(
        new CommandError({
          message: `Invalid --account ${JSON.stringify(wanted)}. Valid values: ${[automaticAccount, ...new Set(connected.map(({ label }) => label))].join(', ')}.`,
        }),
      )
  }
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
      imageInput: models.some(({ id, imageInput }) => id === selection.model && imageInput),
    })),
  )

const changesSettings = ({ model, thinking, speed, account }: ThreadArguments) =>
  [model, thinking, speed, account].some(Option.isSome)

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
  const account = yield* selectAccount(chat.accounts, chat.models, settings.model, args.account)
  const attachmentIds = yield* uploadPaths(args.attach, imageInput)
  const project = yield* server.AddProject({ path: process.cwd() })
  const inputId = InputId.make(crypto.randomUUID())

  const id = yield* server.CreateThread({
    ...settings,
    ...(account && { account }),
    inputId,
    text,
    attachmentIds,
    project: project.path,
    checkout: { _tag: 'Current' },
  })

  return { id, cwd: project.path, after: 0, inputId, runId: undefined } satisfies ThreadSession
})

const namedSettings = ({ model, thinking, speed }: SettingsFlags) => ({
  ...Option.match(model, { onNone: () => ({}), onSome: (value) => ({ model: value }) }),
  ...Option.match(thinking, { onNone: () => ({}), onSome: (value) => ({ thinking: value }) }),
  ...Option.match(speed, { onNone: () => ({}), onSome: (value) => ({ speed: value }) }),
})

const requestSettings = Effect.fnUntraced(function* (detail: ThreadDetail, flags: ThreadArguments) {
  if (!changesSettings(flags)) {
    return { imageInput: detail.imageInput === true, save: Effect.void }
  }

  const server = yield* ServerClient
  const { models, accounts } = yield* server.GetNewChat()
  const { imageInput, model } = yield* selectSettings(models, detail, flags)
  const account = yield* selectAccount(accounts, models, model, flags.account)

  return {
    imageInput,
    save: server.UpdateThreadSettings({
      id: detail.id,
      ...namedSettings(flags),
      ...(account !== undefined && { account }),
    }),
  }
})

const getThread = Effect.fnUntraced(function* (thread: string) {
  const server = yield* ServerClient

  const id = yield* Schema.decodeEffect(ThreadId)(thread).pipe(
    Effect.mapError(() => new CommandError({ message: '--thread must not be empty.' })),
  )

  const detail = yield* server.GetThread({ id }).pipe(
    Effect.catchIf(
      (error) => error._tag === 'WorkspaceError' && error.reason === 'NotFound',
      () =>
        Effect.fail(new CommandError({ message: `No thread found for ${JSON.stringify(id)}.` })),
    ),
  )

  return { id, detail }
})

const steerThread = Effect.fnUntraced(function* (
  thread: string,
  text: string,
  paths: ReadonlyArray<string>,
) {
  const { id, detail } = yield* getThread(thread)
  const { runId } = detail

  if (detail.coordinator !== undefined) {
    return yield* new WorkspaceError({ reason: 'WorkerThread' })
  }

  if (
    detail.id !== id ||
    detail.status !== 'Running' ||
    runId === undefined ||
    detail.pendingQuestion
  ) {
    return yield* new CommandError({
      message: '--steer requires a running thread with no pending question.',
    })
  }

  const server = yield* ServerClient
  const attachmentIds = yield* uploadPaths(paths, detail.imageInput === true)
  const inputId = InputId.make(crypto.randomUUID())

  const receipt = yield* server.SteerThreadRun({ id, runId, inputId, text, attachmentIds }).pipe(
    Effect.mapError((error) =>
      error._tag === 'WorkspaceError' && error.reason === 'Busy'
        ? new CommandError({
            message: 'The thread is busy. Check the active run before sending feedback again.',
          })
        : error,
    ),
  )

  if (receipt !== inputId) {
    return yield* new CommandError({ message: 'The Harness server did not confirm this input.' })
  }

  writeStatus(`Feedback queued for run ${terminalInline(runId)} in thread ${terminalInline(id)}.`)
})

const resumeThread = Effect.fnUntraced(function* (
  args: ThreadArguments,
  thread: string,
  text: Option.Option<string>,
) {
  const server = yield* ServerClient
  const { id, detail } = yield* getThread(thread)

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

type SessionRequest =
  | { readonly _tag: 'Follow'; readonly thread: string }
  | { readonly _tag: 'Submit'; readonly thread: Option.Option<string>; readonly text: string }

const validRequest = Effect.fnUntraced(function* (args: ThreadArguments) {
  const text = Option.getOrElse(args.prompt, () => '')

  if (text.length > threadInputLength) {
    return yield* new CommandError({
      message: `The prompt exceeds ${threadInputLength} characters.`,
    })
  }

  const hasContent = hasInputContent(text, args.attach.length)

  if (args.steer) {
    if (Option.isNone(args.thread)) {
      return yield* new CommandError({ message: '--steer requires --thread <id>.' })
    }

    if (changesSettings(args)) {
      return yield* new CommandError({
        message: 'Cannot use --model, --thinking, --speed, or --account with --steer.',
      })
    }

    if (!hasContent) {
      return yield* new CommandError({ message: '--steer requires a prompt or --attach.' })
    }

    return { _tag: 'Steer', thread: args.thread.value, text } as const
  }

  if (hasContent) {
    return { _tag: 'Submit', thread: args.thread, text } satisfies SessionRequest
  }

  if (Option.isSome(args.prompt)) {
    return yield* new CommandError({ message: 'The prompt must not be empty.' })
  }

  if (Option.isNone(args.thread)) {
    return yield* new CommandError({ message: 'Supply a prompt or --thread <id>.' })
  }

  return { _tag: 'Follow', thread: args.thread.value } satisfies SessionRequest
})

const openThread = (args: ThreadArguments, request: SessionRequest) => {
  if (request._tag === 'Follow') {
    return resumeThread(args, request.thread, Option.none())
  }

  return Option.match(request.thread, {
    onSome: (thread) => resumeThread(args, thread, Option.some(request.text)),
    onNone: () => createThread(args, request.text),
  })
}

const run = Command.make('harness', parameters, (args) =>
  Effect.gen(function* () {
    const request = yield* validRequest(args)

    if (request._tag === 'Steer') {
      return yield* steerThread(request.thread, request.text, args.attach).pipe(
        Effect.provide(ServerClient.layer),
      )
    }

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
              ? 'Cannot change --model, --thinking, --speed, or --account while the thread has an open run.'
              : reason === 'InvalidAccount'
                ? 'The --account is no longer connected to the provider of the model.'
                : workspaceErrorMessage({ reason: 'InvalidSettings' }),
          ),
        ),
      ...serverFileErrors,
      RpcClientError: () =>
        Effect.sync(() => reportError('Lost the connection to the Harness server.')),
    }),
  ),
).pipe(Command.withDescription('Run or resume a Harness thread.'))

const command = run.pipe(
  Command.withSubcommands([serverCommand, serviceCommand, openCommand, traceCommand]),
)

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
