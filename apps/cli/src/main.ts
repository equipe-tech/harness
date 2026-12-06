#!/usr/bin/env bun
import { homedir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import type { ProviderError } from '@harness/agent-loop/model-provider'
import { activeRun, pendingInput } from '@harness/agent-loop/thread-projections'
import { projectPendingQuestion } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { attachmentCountLimit } from '@harness/contracts/input-attachment'
import type { AttachmentId } from '@harness/contracts/input-attachment'
import { projectPrompt } from '@harness/thread-runtime/project-prompt'
import { liveProviders } from '@harness/thread-runtime/provider-runtime'
import { RunObservation } from '@harness/thread-runtime/run-observation'
import {
  harnessRuntimeLayer,
  runtimeConfiguration,
  ThreadCatalog,
  threadCatalogLayer,
  trackThreadRun,
  withThreadLock,
  workToolServices,
} from '@harness/thread-runtime/thread-runtime'
import type { StoredThread } from '@harness/thread-runtime/thread-runtime'
import {
  newThreadDefaults,
  resolveModelSettings,
  sameThreadSettings,
} from '@harness/thread-runtime/thread-settings'
import type { NewThreadSettings, ThreadSettings } from '@harness/thread-runtime/thread-settings'
import { closeLostCommandSessions } from '@harness/tools/command-session-closure'
import { CommandSessions } from '@harness/tools/command-sessions'
import {
  Clock,
  Data,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  PubSub,
  Result,
  Schema,
} from 'effect'
import { Argument, Command, Flag } from 'effect/cli'

import { attachmentErrorMessage, uploadPaths } from './cli-attachments.ts'
import { terminalInline } from './terminal-inline.ts'
import { makeThreadTimeline } from './timeline.ts'

type RunOptions = NewThreadSettings

type SettingsFlags = { readonly [K in keyof ThreadSettings]: Option.Option<ThreadSettings[K]> }

type ThreadArguments = SettingsFlags & {
  readonly prompt: Option.Option<string>
  readonly thread: Option.Option<string>
  readonly attach: ReadonlyArray<string>
}

type RunInterrupt = {
  readonly signal: Deferred.Deferred<void>
  readonly setForceExitCleanup: (cleanup: () => void) => void
}

type RunInput = RunInterrupt & {
  readonly prompt: Option.Option<string>
  readonly attachments: ReadonlyArray<AttachmentId>
}

const defaults: RunOptions = newThreadDefaults

const parameters = {
  prompt: Argument.String('prompt').pipe(Argument.optional),
  attach: Flag.String('attach').pipe(
    Flag.atMost(attachmentCountLimit),
    Flag.withDescription('Attach an image by path. Repeat to attach more images.'),
  ),
  thread: Flag.String('thread').pipe(Flag.optional, Flag.withDescription('Resume a thread by id.')),
  model: Flag.String('model').pipe(
    Flag.optional,
    Flag.withDescription(`Model ID. New thread default: ${defaults.model}.`),
  ),
  thinking: Flag.String('thinking').pipe(
    Flag.optional,
    Flag.withDescription(`Thinking level. New thread default: ${defaults.thinking}.`),
  ),
  speed: Flag.String('speed').pipe(
    Flag.optional,
    Flag.withDescription(`Model speed. New thread default: ${defaults.speed}.`),
  ),
  toolMode: Flag.Literals('tool-mode', ['code', 'direct']).pipe(
    Flag.optional,
    Flag.withDescription(`Tool mode. New thread default: ${defaults.toolMode}.`),
  ),
}

const runOptions = (flags: SettingsFlags, stored: ThreadSettings = defaults) =>
  resolveModelSettings({
    model: Option.getOrElse(flags.model, () => stored.model),
    thinking: Option.getOrElse(flags.thinking, () => stored.thinking),
    speed: Option.getOrElse(flags.speed, () => stored.speed),
  }).pipe(
    Effect.map((selection) => ({
      ...selection,
      toolMode: Option.getOrElse(flags.toolMode, () => stored.toolMode),
    })),
  )

class CommandError extends Data.TaggedError('CommandError')<{ readonly message: string }> {}

const writeStatus = (line: string) => {
  process.stderr.write(`${line}\n`)
}

const reportError = (message: string, line = writeStatus) => {
  line(`Error: ${terminalText(message)}`)

  process.exitCode ??= 1
}

const terminalText = (text: string) =>
  text.replaceAll(/\p{Cc}/gu, (char) => (char === '\n' || char === '\t' ? char : ''))

const makeWriter = (terminal: boolean) => {
  let lineOpen = false

  return {
    text: (value: string) => {
      const text = terminalText(value)

      if (text) {
        process.stdout.write(text)

        lineOpen = terminal && !text.endsWith('\n')
      }
    },
    line: (value: string) => {
      if (lineOpen) {
        process.stdout.write('\n')

        lineOpen = false
      }

      writeStatus(terminalText(value))
    },
  }
}

const interruptSignal = Effect.acquireRelease(
  Effect.sync(() => {
    const signal = Deferred.makeUnsafe<void>()
    let forceExitCleanup: (() => void) | undefined

    const interrupt = () => {
      if (process.exitCode === 130) {
        forceExitCleanup?.()

        process.exit(130)
      }

      process.exitCode = 130

      Effect.runSync(Deferred.succeed(signal, undefined))
    }

    process.on('SIGINT', interrupt)

    const runInterrupt: RunInterrupt = {
      signal,
      setForceExitCleanup: (cleanup) => {
        forceExitCleanup = cleanup
      },
    }

    return { runInterrupt, interrupt }
  }),
  ({ interrupt }) =>
    Effect.sync(() => {
      process.off('SIGINT', interrupt)
    }),
)

const showProviderError = (error: ProviderError, line: typeof writeStatus) => {
  reportError(error.message, line)

  if (error.reason === 'SignedOut') {
    line(
      'Sign in with `bun run packages/provider-codex/scripts/sign-in.ts` from the Harness checkout.',
    )
  }
}

const writePendingQuestion = (
  question: ReturnType<typeof projectPendingQuestion>,
  line: typeof writeStatus,
) => {
  if (question) {
    line(`Question: ${terminalInline(question.question)}`)

    for (const option of question.options) {
      line(`  - ${terminalInline(option)}`)
    }
  }
}

const runThread = (id: ThreadId, { prompt, signal, attachments }: RunInput) =>
  Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore
    const observation = yield* RunObservation
    const catalog = yield* ThreadCatalog
    const sessions = yield* CommandSessions
    const subscription = yield* observation.subscribe
    const terminal = process.stdout.isTTY === true
    const writer = makeWriter(terminal)
    const started = yield* Clock.monotonicTimeNanos
    const timeline = makeThreadTimeline(writer, Date.now, { id, store, streamDeltas: terminal })

    const outputWriter = yield* Effect.forever(
      Effect.uninterruptibleMask((restore) =>
        restore(PubSub.take(subscription)).pipe(Effect.flatMap(timeline.render)),
      ),
    ).pipe(Effect.forkChild({ startImmediately: true }))

    const cancel = loop.cancel(id).pipe(
      Effect.as(true),
      Effect.catchTag('ThreadStoreError', ({ operation }) =>
        Effect.sync(() => {
          reportError(
            `Could not cancel the run: could not ${operation} thread history.`,
            writer.line,
          )

          return false
        }),
      ),
    )

    const execute = Effect.gen(function* () {
      if (Option.isSome(prompt)) {
        yield* loop.submit(id, prompt.value, 'Interrupt', undefined, attachments)
      } else {
        const history = yield* store.read(id)

        if (Option.isNone(activeRun(history)) && pendingInput(history).length === 0) {
          writer.line('Nothing to run. Supply a prompt to continue this thread.')

          return
        }
      }

      if (yield* Deferred.isDone(signal)) {
        yield* cancel

        return
      }

      const running = yield* loop.run(id).pipe(Effect.forkChild({ startImmediately: true }))

      yield* Effect.raceFirst(Fiber.await(running), Deferred.await(signal))

      if ((yield* Deferred.isDone(signal)) && !(yield* cancel)) {
        return yield* Fiber.interrupt(running)
      }

      yield* Fiber.join(running)
    })

    const result = yield* Effect.result(trackThreadRun(database, id, execute))

    yield* sessions.closeThread(id)

    yield* closeLostCommandSessions(id).pipe(
      Effect.catchTag('ThreadStoreError', ({ operation }) =>
        Effect.sync(() => reportError(`Could not ${operation} thread history.`, writer.line)),
      ),
    )

    yield* Fiber.interrupt(outputWriter)

    yield* Effect.forEach(yield* PubSub.takeUpTo(subscription, Infinity), timeline.render, {
      discard: true,
    })

    if (Result.isFailure(result)) {
      const error = result.failure

      if (error._tag === 'ProviderError') {
        showProviderError(error, writer.line)
      } else if (error._tag === 'ThreadLockError') {
        reportError(error.message, writer.line)
      } else if (error._tag === 'InputIdConflict') {
        reportError('This input ID was already used for different input.', writer.line)
      } else if (error._tag === 'AttachmentError') {
        reportError(attachmentErrorMessage(error), writer.line)
      } else {
        reportError(`Could not ${error.operation} thread history.`, writer.line)
      }
    }

    const question = Result.isSuccess(result)
      ? projectPendingQuestion(yield* store.read(id))
      : undefined

    writePendingQuestion(question, writer.line)

    const resume = `harness --thread ${id}${question ? ' "answer"' : ''}`
    const { responses, input, output, cacheRead, cacheWrite } = yield* observation.usage
    const elapsed = Number((yield* Clock.monotonicTimeNanos) - started) / 1e9

    writer.line(
      `Thread ${id} | Resume: ${resume} | Responses: ${responses} | Tokens: input ${input}, output ${output}, cache read ${cacheRead}, cache write ${cacheWrite} | Wall time: ${elapsed.toFixed(2)}s`,
    )

    if (timeline.endSequence !== undefined) {
      yield* catalog.markRead(id, timeline.endSequence)
    }
  })

const database = join(homedir(), '.harness', 'threads.sqlite')

const runConfiguredThread = (
  id: ThreadId,
  { cwd, systemPrompt, ...options }: Pick<StoredThread, 'cwd' | 'systemPrompt'> & RunOptions,
  input: RunInput,
  saveSettings = false,
) =>
  Effect.gen(function* () {
    if (saveSettings) {
      const catalog = yield* ThreadCatalog

      yield* catalog.updateSettings(id, options)
    }

    const sessions = yield* CommandSessions

    input.setForceExitCleanup(sessions.killAll)

    writeStatus(`Thread ${id} in ${terminalInline(cwd)}`)

    yield* runThread(id, input)
  }).pipe(
    Effect.scoped,
    Effect.provide(
      harnessRuntimeLayer(database, cwd, runtimeConfiguration({ systemPrompt, ...options })).pipe(
        Layer.provideMerge(workToolServices(database)),
      ),
    ),
  )

const openThread = (args: ThreadArguments, interrupt: RunInterrupt) =>
  Effect.gen(function* () {
    const input = { prompt: args.prompt, ...interrupt }
    const catalog = yield* ThreadCatalog

    if (Option.isNone(args.thread)) {
      const cwd = process.cwd()

      return yield* Effect.gen(function* () {
        const options = yield* runOptions(args)

        const systemPrompt = yield* projectPrompt(cwd).pipe(
          Effect.mapError(({ message }) => new CommandError({ message })),
        )

        const attachments = yield* uploadPaths(database, options.model, args.attach)

        const thread = { cwd, systemPrompt, ...options }
        const id = yield* catalog.create(thread)

        yield* withThreadLock(
          database,
          id,
          runConfiguredThread(id, thread, { ...input, attachments }),
        )
      }).pipe(Effect.provide(liveProviders(cwd)))
    }

    const id = yield* Schema.decodeUnknownEffect(ThreadId)(args.thread.value).pipe(
      Effect.mapError(() => new CommandError({ message: '--thread must not be empty.' })),
    )

    if (!(yield* catalog.exists(id))) {
      return yield* new CommandError({ message: `No thread found for ${JSON.stringify(id)}.` })
    }

    yield* withThreadLock(
      database,
      id,
      Effect.gen(function* () {
        const thread = Option.getOrThrow(yield* catalog.find(id))
        const fs = yield* FileSystem.FileSystem

        const directory = yield* fs.stat(thread.cwd).pipe(
          Effect.mapError(
            ({ reason }) =>
              new CommandError({
                message: `Could not access saved working directory ${JSON.stringify(thread.cwd)} (${reason._tag}).`,
              }),
          ),
        )

        if (directory.type !== 'Directory') {
          return yield* new CommandError({
            message: `Saved working directory ${JSON.stringify(thread.cwd)} is not a directory.`,
          })
        }

        yield* Effect.gen(function* () {
          const options = yield* runOptions(args, thread)

          const changing = !sameThreadSettings(thread, options)

          if (args.attach.length > 0 && changing) {
            yield* catalog.ensureSettingsEditable(id)
          }

          const attachments = yield* uploadPaths(database, options.model, args.attach, id)

          yield* runConfiguredThread(
            id,
            { ...thread, ...options },
            { ...input, attachments },
            changing,
          )
        }).pipe(Effect.provide(liveProviders(thread.cwd)))
      }),
    )
  }).pipe(Effect.provide(threadCatalogLayer(database)))

const command = Command.make('harness', parameters, (args) =>
  Effect.gen(function* () {
    if (Option.isSome(args.prompt) && !args.prompt.value.trim()) {
      return yield* new CommandError({ message: 'The prompt must not be empty.' })
    }

    if (Option.isNone(args.prompt) && Option.isNone(args.thread)) {
      return yield* new CommandError({ message: 'Supply a prompt or --thread <id>.' })
    }

    if (args.attach.length > 0 && Option.isNone(args.prompt)) {
      return yield* new CommandError({ message: 'Supply a prompt with --attach.' })
    }

    const { runInterrupt } = yield* interruptSignal

    yield* openThread(args, runInterrupt)
  }).pipe(
    Effect.scoped,
    Effect.catchTags({
      CommandError: ({ message }) => Effect.sync(() => reportError(message)),
      AttachmentPathError: ({ message }) => Effect.sync(() => reportError(message)),
      AttachmentError: (error) => Effect.sync(() => reportError(attachmentErrorMessage(error))),
      InvalidModelSelection: ({ field, value, choices }) =>
        Effect.sync(() =>
          reportError(
            `Invalid --${field} ${JSON.stringify(value)}. Valid values: ${choices.join(', ')}.`,
          ),
        ),
      ThreadSettingsOpenRun: () =>
        Effect.sync(() =>
          reportError(
            'Cannot change --model, --thinking, --speed, or --tool-mode while the thread has an open run.',
          ),
        ),
      DuplicateModelDeclaration: ({ modelId }) =>
        Effect.sync(() => reportError(`Multiple providers declare ${modelId}.`)),
      ThreadCatalogError: ({ operation }) =>
        Effect.sync(() => reportError(`Could not ${operation} the thread catalog.`)),
      ThreadLockError: ({ message }) => Effect.sync(() => reportError(message)),
      ThreadStoreError: ({ operation }) =>
        Effect.sync(() => reportError(`Could not ${operation} thread history.`)),
    }),
  ),
).pipe(Command.withDescription('Run or resume a Harness thread.'))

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
