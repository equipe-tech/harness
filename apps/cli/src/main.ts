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
import type { ModelChoice, ThreadSessionState } from '@harness/contracts/workspace-rpc'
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
import { CommandError, reportError } from './terminal-output.ts'
import { followThread } from './thread-session.ts'
import type { ThreadSession } from './thread-session.ts'
import { traceCommand } from './trace-command.ts'

type SettingsFlags = { readonly [K in keyof ThreadSettings]: Option.Option<ThreadSettings[K]> }

type ThreadArguments = SettingsFlags & {
  readonly account: Option.Option<string>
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
  account: Flag.String('account').pipe(
    Flag.optional,
    Flag.withDescription('Provider account email or ID, or auto to let Harness choose.'),
  ),
}

const automaticAccount = 'auto'

const usesAutomaticAccount = (value: string) => value.trim().toLowerCase() === automaticAccount

const threadOptions = (
  server: ServerClient['Service'],
  account: Option.Option<string>,
  cwd: string | undefined,
) => {
  const includeAccounts = Option.exists(account, (value) => !usesAutomaticAccount(value))

  return server.GetThreadOptions({ includeAccounts, ...(includeAccounts && cwd && { cwd }) })
}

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

  if (usesAutomaticAccount(wanted)) {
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

const changesSettings = (
  saved: Pick<ThreadSettings, 'model' | 'thinking' | 'speed'>,
  { model, thinking, speed }: SettingsFlags,
) =>
  Option.exists(model, (value) => value !== saved.model) ||
  Option.exists(thinking, (value) => value !== saved.thinking) ||
  Option.exists(speed, (value) => value !== saved.speed)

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
  const chat = yield* threadOptions(server, args.account, process.cwd())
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

const requestSettings = Effect.fnUntraced(function* (
  detail: ThreadSessionState,
  flags: ThreadArguments,
) {
  if (!changesSettings(detail, flags) && Option.isNone(flags.account)) {
    return { imageInput: detail.imageInput === true, save: Effect.void }
  }

  const server = yield* ServerClient
  const { models, accounts } = yield* threadOptions(server, flags.account, detail.cwd)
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

const resumeThread = Effect.fnUntraced(function* (
  args: ThreadArguments,
  thread: string,
  text: Option.Option<string>,
) {
  const server = yield* ServerClient

  const id = yield* Schema.decodeUnknownEffect(ThreadId)(thread).pipe(
    Effect.mapError(() => new CommandError({ message: '--thread must not be empty.' })),
  )

  const detail = yield* server.GetThreadSession({ id }).pipe(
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

type ThreadRequest =
  | { readonly _tag: 'Follow'; readonly thread: string }
  | { readonly _tag: 'Submit'; readonly thread: Option.Option<string>; readonly text: string }

const validRequest = Effect.fnUntraced(function* (args: ThreadArguments) {
  const text = Option.getOrElse(args.prompt, () => '')

  if (text.length > threadInputLength) {
    return yield* new CommandError({
      message: `The prompt exceeds ${threadInputLength} characters.`,
    })
  }

  if (hasInputContent(text, args.attach.length)) {
    return { _tag: 'Submit', thread: args.thread, text } satisfies ThreadRequest
  }

  if (Option.isSome(args.prompt)) {
    return yield* new CommandError({ message: 'The prompt must not be empty.' })
  }

  if (Option.isNone(args.thread)) {
    return yield* new CommandError({ message: 'Supply a prompt or --thread <id>.' })
  }

  return { _tag: 'Follow', thread: args.thread.value } satisfies ThreadRequest
})

const openThread = (args: ThreadArguments, request: ThreadRequest) => {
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

declare const HARNESS_VERSION: string

const version = typeof HARNESS_VERSION === 'string' ? HARNESS_VERSION : '0.0.0-dev'

const exit = await Effect.runPromiseExit(
  Command.runWith(command, { version })(process.argv.slice(2)).pipe(
    Effect.provide(BunServices.layer),
  ),
)

if (Exit.isFailure(exit)) {
  if (exit.cause.reasons.some((reason) => reason._tag === 'Die')) {
    reportError('Harness stopped unexpectedly.')
  }

  process.exitCode ??= 1
}
