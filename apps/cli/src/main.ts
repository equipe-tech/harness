#!/usr/bin/env bun
import { homedir } from 'node:os'
import { join, relative, sep } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { AgentLoop } from '@harness/agent-loop/agent-loop'
import type { ModelSettings, ProviderError } from '@harness/agent-loop/model-provider'
import { activeRun, pendingInput } from '@harness/agent-loop/thread-projections'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { claudeModels } from '@harness/provider-claude/claude-models'
import { codexModels } from '@harness/provider-codex/codex-models'
import {
  Clock,
  Data,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Option,
  PubSub,
  Result,
  Schema,
  Stream,
} from 'effect'
import { Argument, Command, Flag } from 'effect/cli'

import {
  harnessRuntimeLayer,
  RunObservation,
  ThreadCatalog,
  threadCatalogLayer,
  withThreadLock,
} from './harness-runtime.ts'
import type { AppendedEvent } from './harness-runtime.ts'
import { eventLine } from './timeline.ts'

type RunOptions = Omit<typeof ModelSettings.Service, 'systemPrompt' | 'toolMode'> & {
  readonly toolMode: 'code' | 'direct'
}

const defaults: RunOptions = {
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
  toolMode: 'code',
}

const parameters = {
  prompt: Argument.String('prompt').pipe(Argument.optional),
  thread: Flag.String('thread').pipe(Flag.optional, Flag.withDescription('Resume a thread by id.')),
  model: Flag.String('model').pipe(
    Flag.withDefault(defaults.model),
    Flag.withDescription(`Model ID. Default: ${defaults.model}.`),
  ),
  thinking: Flag.String('thinking').pipe(
    Flag.withDefault(defaults.thinking),
    Flag.withDescription(`Thinking level. Default: ${defaults.thinking}.`),
  ),
  speed: Flag.String('speed').pipe(
    Flag.withDefault(defaults.speed),
    Flag.withDescription(`Model speed. Default: ${defaults.speed}.`),
  ),
  toolMode: Flag.Literals('tool-mode', ['code', 'direct']).pipe(
    Flag.withDefault(defaults.toolMode),
    Flag.withDescription(`Tool mode. Default: ${defaults.toolMode}.`),
  ),
}

const models = [...codexModels, ...claudeModels]

const invalidOption = (flag: string, value: string, choices: ReadonlyArray<string>) =>
  new CommandError({
    message: `Invalid --${flag} ${JSON.stringify(value)}. Valid values: ${choices.join(', ')}.`,
  })

const runOptions = (args: {
  readonly model: string
  readonly thinking: string
  readonly speed: string
  readonly toolMode: RunOptions['toolMode']
}) =>
  Effect.gen(function* () {
    const model = models.find(({ id }) => id === args.model)

    if (!model) {
      return yield* invalidOption(
        'model',
        args.model,
        models.map(({ id }) => id),
      )
    }

    const thinking = model.thinkingLevels.find((level) => level === args.thinking)

    if (!thinking) {
      return yield* invalidOption('thinking', args.thinking, model.thinkingLevels)
    }

    const speed = model.speeds.find((value) => value === args.speed)

    if (!speed) {
      return yield* invalidOption('speed', args.speed, model.speeds)
    }

    return { model: model.id, thinking, speed, toolMode: args.toolMode } satisfies RunOptions
  })

class CommandError extends Data.TaggedError('CommandError')<{ readonly message: string }> {}

const basePrompt =
  'You are a coding assistant working in the current project. Follow the user request and project instructions. Verify changes and summarize what you did. Do not commit or publish without the user asking.'

const gitRoot = (cwd: string) =>
  Effect.tryPromise({
    try: async () => {
      const git = Bun.spawn(['git', 'rev-parse', '--show-toplevel'], {
        cwd,
        stdout: 'pipe',
        stderr: 'ignore',
      })

      const [code, output] = await Promise.all([git.exited, git.stdout.text()])

      return code === 0 ? output.trimEnd() : cwd
    },
    catch: () => new CommandError({ message: 'Could not run Git to find the project root.' }),
  })

const projectPrompt = (cwd: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* gitRoot(cwd)
    const directories = relative(root, cwd).split(sep).filter(Boolean)

    const paths = [
      root,
      ...directories.map((_, index) => join(root, ...directories.slice(0, index + 1))),
    ]

    const sections = yield* Effect.forEach(paths, (path) =>
      fs.readFileString(join(path, 'AGENTS.md')).pipe(
        Effect.map((text) => `# ${relative(root, join(path, 'AGENTS.md'))}\n\n${text}`),
        Effect.catchIf(
          (error) => error.reason._tag === 'NotFound',
          () => Effect.succeed(''),
        ),
      ),
    )

    return [basePrompt, ...sections.filter(Boolean)].join('\n\n')
  })

const openThread = (thread: Option.Option<string>) =>
  Effect.gen(function* () {
    const catalog = yield* ThreadCatalog

    if (Option.isNone(thread)) {
      const cwd = process.cwd()
      const systemPrompt = yield* projectPrompt(cwd)
      const id = yield* catalog.create({ cwd, systemPrompt })

      return { id, cwd, systemPrompt }
    }

    const id = yield* Schema.decodeUnknownEffect(ThreadId)(thread.value).pipe(
      Effect.mapError(() => new CommandError({ message: '--thread must not be empty.' })),
    )

    const stored = yield* catalog.find(id)

    if (Option.isNone(stored)) {
      return yield* new CommandError({ message: `No thread found for ${JSON.stringify(id)}.` })
    }

    return { id, ...stored.value }
  })

const writeLine = (line: string) => {
  process.stdout.write(`${line}\n`)
}

const reportError = (message: string) => {
  process.stderr.write(`Error: ${terminalText(message)}\n`)

  process.exitCode ??= 1
}

const terminalText = (text: string) =>
  text.replaceAll(/\p{Cc}/gu, (char) => (char === '\n' || char === '\t' ? char : ''))

const makeWriter = () => {
  let lineOpen = false

  return {
    text: (value: string) => {
      const text = terminalText(value)

      if (text) {
        process.stdout.write(text)

        lineOpen = !text.endsWith('\n')
      }
    },
    line: (value: string) => {
      if (lineOpen) {
        process.stdout.write('\n')

        lineOpen = false
      }

      writeLine(terminalText(value))
    },
  }
}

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

const showProviderError = (error: ProviderError) => {
  reportError(error.message)

  if (error.message.startsWith('ChatGPT access failed (SignedOut:')) {
    process.stderr.write(
      'Sign in with `bun run packages/provider-codex/scripts/sign-in.ts` from the Harness checkout.\n',
    )
  }
}

const resumeCommand = (id: ThreadId, options: RunOptions) => {
  return [
    'harness',
    '--thread',
    id,
    ...(options.model === defaults.model ? [] : ['--model', options.model]),
    ...(options.thinking === defaults.thinking ? [] : ['--thinking', options.thinking]),
    ...(options.speed === defaults.speed ? [] : ['--speed', options.speed]),
    ...(options.toolMode === defaults.toolMode ? [] : ['--tool-mode', options.toolMode]),
  ].join(' ')
}

const runThread = (id: ThreadId, prompt: Option.Option<string>, options: RunOptions) =>
  Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore
    const observation = yield* RunObservation
    const events = yield* observation.subscribe
    const { signal } = yield* interruptSignal
    const writer = makeWriter()
    const started = yield* Clock.monotonicTimeNanos

    const render = ({ threadId, event }: AppendedEvent) =>
      Effect.sync(() => {
        const line = threadId === id ? eventLine(event) : undefined

        if (line) {
          writer.line(line)
        }
      })

    const eventWriter = yield* Effect.forever(
      Effect.uninterruptibleMask((restore) =>
        restore(PubSub.take(events)).pipe(Effect.flatMap(render)),
      ),
    ).pipe(Effect.forkChild({ startImmediately: true }))

    yield* loop.deltas.pipe(
      Stream.filter(({ threadId }) => threadId === id),
      Stream.runForEach(({ text }) => Effect.sync(() => writer.text(text))),
      Effect.forkChild({ startImmediately: true }),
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

      const running = yield* loop.run(id).pipe(Effect.forkChild({ startImmediately: true }))

      const cancelling = yield* Deferred.await(signal).pipe(
        Effect.andThen(loop.cancel(id)),
        Effect.forkChild({ startImmediately: true }),
      )

      const result = yield* Effect.result(Fiber.join(running))

      if (yield* Deferred.isDone(signal)) {
        yield* Fiber.join(cancelling)
      }

      return yield* Effect.fromResult(result)
    })

    const result = yield* Effect.result(execute)

    yield* Fiber.interrupt(eventWriter)

    yield* Effect.forEach(yield* PubSub.takeUpTo(events, Infinity), render, { discard: true })

    if (Result.isFailure(result)) {
      const error = result.failure

      if (error._tag === 'ProviderError') {
        showProviderError(error)
      } else {
        reportError(`Could not ${error.operation} thread history.`)
      }
    }

    const { requests, input, output, cacheRead, cacheWrite } = yield* observation.usage
    const elapsed = Number((yield* Clock.monotonicTimeNanos) - started) / 1e9

    writer.line(
      `Thread ${id} | Resume: ${resumeCommand(id, options)} | Requests: ${requests} | Tokens: input ${input}, output ${output}, cache read ${cacheRead}, cache write ${cacheWrite} | Wall time: ${elapsed.toFixed(2)}s`,
    )
  })

const database = join(homedir(), '.harness', 'threads.sqlite')

const command = Command.make('harness', parameters, (args) =>
  Effect.gen(function* () {
    if (Option.isSome(args.prompt) && !args.prompt.value.trim()) {
      return yield* new CommandError({ message: 'The prompt must not be empty.' })
    }

    if (Option.isNone(args.prompt) && Option.isNone(args.thread)) {
      return yield* new CommandError({ message: 'Supply a prompt or --thread <id>.' })
    }

    const options = yield* runOptions(args)

    const { id, cwd, systemPrompt } = yield* openThread(args.thread).pipe(
      Effect.provide(threadCatalogLayer(database)),
    )

    const runtime = harnessRuntimeLayer(database, cwd, {
      ...options,
      systemPrompt,
      toolMode: options.toolMode === 'code' ? 'code-mode' : 'direct',
    })

    yield* withThreadLock(
      database,
      id,
      Effect.gen(function* () {
        writeLine(`Thread ${id} in ${terminalText(cwd)}`)

        yield* runThread(id, args.prompt, options).pipe(Effect.scoped, Effect.provide(runtime))
      }),
    )
  }).pipe(
    Effect.catchTags({
      CommandError: ({ message }) => Effect.sync(() => reportError(message)),
      DuplicateModelDeclaration: ({ modelId }) =>
        Effect.sync(() => reportError(`Multiple providers declare ${modelId}.`)),
      PlatformError: () => Effect.sync(() => reportError('Could not read project instructions.')),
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
