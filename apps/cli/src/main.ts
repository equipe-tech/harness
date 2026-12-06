#!/usr/bin/env bun
import { homedir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ProviderError } from '@harness/agent-loop/model-provider'
import { activeRun, pendingInput } from '@harness/agent-loop/thread-projections'
import { projectPendingQuestion } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { projectPrompt } from '@harness/thread-runtime/project-prompt'
import { liveProviders } from '@harness/thread-runtime/provider-runtime'
import {
  harnessRuntimeLayer,
  RunObservation,
  runtimeConfiguration,
  ThreadCatalog,
  threadCatalogLayer,
  newThreadDefaults,
  trackThreadRun,
  withThreadLock,
  workToolServices,
} from '@harness/thread-runtime/thread-runtime'
import type {
  NewThreadSettings,
  RunOutput,
  StoredThread,
  ThreadSettings,
} from '@harness/thread-runtime/thread-runtime'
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

import { makeTimeline } from './timeline.ts'

type RunOptions = NewThreadSettings

type SettingsFlags = { readonly [K in keyof ThreadSettings]: Option.Option<ThreadSettings[K]> }

type ThreadArguments = SettingsFlags & {
  readonly prompt: Option.Option<string>
  readonly thread: Option.Option<string>
}

type RunInterrupt = {
  readonly signal: Deferred.Deferred<void>
  readonly setForceExitCleanup: (cleanup: () => void) => void
}

type RunInput = RunInterrupt & { readonly prompt: Option.Option<string> }

const defaults: RunOptions = newThreadDefaults

const parameters = {
  prompt: Argument.String('prompt').pipe(Argument.optional),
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

const invalidOption = (flag: string, value: string, choices: ReadonlyArray<string>) =>
  new CommandError({
    message: `Invalid --${flag} ${JSON.stringify(value)}. Valid values: ${choices.join(', ')}.`,
  })

const runOptions = (flags: SettingsFlags, stored: ThreadSettings = defaults) =>
  Effect.gen(function* () {
    const { models } = yield* ModelProvider
    const modelId = Option.getOrElse(flags.model, () => stored.model)
    const model = models.find(({ id }) => id === modelId)

    if (!model) {
      return yield* invalidOption(
        'model',
        modelId,
        models.map(({ id }) => id),
      )
    }

    const thinkingValue = Option.getOrElse(flags.thinking, () => stored.thinking)
    const thinking = model.thinkingLevels.find((level) => level === thinkingValue)

    if (!thinking) {
      return yield* invalidOption('thinking', thinkingValue, model.thinkingLevels)
    }

    const speedValue = Option.getOrElse(flags.speed, () => stored.speed)
    const speed = model.speeds.find((value) => value === speedValue)

    if (!speed) {
      return yield* invalidOption('speed', speedValue, model.speeds)
    }

    const toolMode = Option.getOrElse(flags.toolMode, () => stored.toolMode)

    return { model: model.id, thinking, speed, toolMode } satisfies RunOptions
  })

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

const terminalInline = (text: string) =>
  text.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) =>
    char === '\n' ? String.raw`\n` : `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )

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

const runThread = (id: ThreadId, { prompt, signal }: RunInput) =>
  Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore
    const observation = yield* RunObservation
    const catalog = yield* ThreadCatalog
    const subscription = yield* observation.subscribe
    const terminal = process.stdout.isTTY === true
    const writer = makeWriter(terminal)
    const started = yield* Clock.monotonicTimeNanos
    const renderEntry = makeTimeline(writer, Date.now, { streamDeltas: terminal })

    let endSequence: number | undefined

    const render = (entry: RunOutput) =>
      Effect.sync(() => {
        if (entry.threadId === id) {
          renderEntry(entry)

          if (
            entry._tag === 'EventAppended' &&
            (entry.event._tag === 'RunEnded' || entry.event._tag === 'RunCancelled')
          ) {
            endSequence = entry.event.sequence
          }
        }
      })

    const outputWriter = yield* Effect.forever(
      Effect.uninterruptibleMask((restore) =>
        restore(PubSub.take(subscription)).pipe(Effect.flatMap(render)),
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
        yield* loop.submit(id, prompt.value, 'Interrupt')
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

    yield* Fiber.interrupt(outputWriter)

    yield* Effect.forEach(yield* PubSub.takeUpTo(subscription, Infinity), render, { discard: true })

    if (Result.isFailure(result)) {
      const error = result.failure

      if (error._tag === 'ProviderError') {
        showProviderError(error, writer.line)
      } else if (error._tag === 'ThreadLockError') {
        reportError(error.message, writer.line)
      } else if (error._tag === 'InputIdConflict') {
        reportError('This input ID was already used for different text.', writer.line)
      } else {
        reportError(`Could not ${error.operation} thread history.`, writer.line)
      }
    }

    const question = Result.isSuccess(result)
      ? projectPendingQuestion(yield* store.read(id))
      : undefined

    if (question) {
      writer.line(`Question: ${terminalInline(question.question)}`)

      for (const option of question.options) {
        writer.line(`  - ${terminalInline(option)}`)
      }
    }

    const resume = `harness --thread ${id}${question ? ' "answer"' : ''}`
    const { responses, input, output, cacheRead, cacheWrite } = yield* observation.usage
    const elapsed = Number((yield* Clock.monotonicTimeNanos) - started) / 1e9

    writer.line(
      `Thread ${id} | Resume: ${resume} | Responses: ${responses} | Tokens: input ${input}, output ${output}, cache read ${cacheRead}, cache write ${cacheWrite} | Wall time: ${elapsed.toFixed(2)}s`,
    )

    if (endSequence !== undefined) {
      yield* catalog.markRead(id, endSequence)
    }
  })

const database = join(homedir(), '.harness', 'threads.sqlite')

const saveSettings = (id: ThreadId, stored: ThreadSettings, options: RunOptions) =>
  Effect.gen(function* () {
    if (
      stored.model === options.model &&
      stored.thinking === options.thinking &&
      stored.speed === options.speed &&
      stored.toolMode === options.toolMode
    ) {
      return
    }

    const store = yield* ThreadStore

    if (Option.isSome(activeRun(yield* store.read(id)))) {
      return yield* new CommandError({
        message:
          'Cannot change --model, --thinking, --speed, or --tool-mode while the thread has an open run.',
      })
    }

    const catalog = yield* ThreadCatalog

    yield* catalog.updateSettings(id, options)
  })

const runConfiguredThread = (
  id: ThreadId,
  { cwd, systemPrompt, ...options }: Pick<StoredThread, 'cwd' | 'systemPrompt'> & RunOptions,
  input: RunInput,
  stored?: ThreadSettings,
) =>
  Effect.gen(function* () {
    if (stored) {
      yield* saveSettings(id, stored, options)
    }

    const sessions = yield* CommandSessions

    input.setForceExitCleanup(sessions.killAll)

    writeStatus(`Thread ${id} in ${terminalInline(cwd)}`)

    yield* runThread(id, input)
  }).pipe(
    Effect.scoped,
    Effect.provide(
      harnessRuntimeLayer(database, cwd, runtimeConfiguration({ systemPrompt, ...options })).pipe(
        Layer.provideMerge(workToolServices),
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

        const thread = { cwd, systemPrompt, ...options }
        const id = yield* catalog.create(thread)

        yield* withThreadLock(database, id, runConfiguredThread(id, thread, input))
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

          yield* runConfiguredThread(id, { ...thread, ...options }, input, thread)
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

    const { runInterrupt } = yield* interruptSignal

    yield* openThread(args, runInterrupt)
  }).pipe(
    Effect.scoped,
    Effect.catchTags({
      CommandError: ({ message }) => Effect.sync(() => reportError(message)),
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
