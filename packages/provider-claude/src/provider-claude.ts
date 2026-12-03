import { BunServices } from '@effect/platform-bun'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import type { ModelRequest } from '@harness/agent-loop/model-provider'
import type { ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem, Layer, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'

import { importHistory, streamEpisode } from './claude-episode.ts'
import { supportsStructuredImport } from './claude-launch.ts'
import { checkCli, processFailed, startProcess } from './claude-process.ts'
import type { ClaudeCommand, ClaudeProcess } from './claude-process.ts'
import { userLine } from './cli-protocol.ts'
import { labeledHistory, structuredHistory, textBlock } from './history-import.ts'
import { acknowledge, launchSignature, planRequest } from './session-plan.ts'
import type { ClaudeSession, RequestPlan } from './session-plan.ts'
import { makeExchange } from './tool-exchange.ts'
import type { ToolExchange } from './tool-exchange.ts'

export type ClaudeOptions = Partial<ClaudeCommand> & { readonly allowUsageCredits?: boolean }

type Parked = {
  readonly process: ClaudeProcess
  readonly state: ClaudeSession
  readonly held: ToolExchange | undefined
}

const resume = Effect.fnUntraced(function* (
  session: Parked,
  input: Extract<RequestPlan, { _tag: 'Continue' }>['input'],
  tools: ModelRequest['tools'],
) {
  if (input._tag === 'User') {
    yield* session.process.write(userLine(input.messages.map(({ text }) => textBlock(text))))
  } else {
    if (!session.held) {
      return yield* processFailed
    }

    yield* session.held.supply(input.results)
  }

  return { child: session.process, exchange: makeExchange(session.process, tools) }
})

const makeProvider = Effect.fnUntraced(function* (options: ClaudeOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fs = yield* FileSystem.FileSystem
  const owner = yield* Effect.scope

  const command = {
    command: options.command ?? 'claude',
    args: options.args ?? [],
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? {},
  }

  const version = yield* Effect.cached(checkCli(spawner, command))
  const sessions = new Map<ThreadId, Parked>()
  const inFlight = new Set<ThreadId>()

  const acquire = (id: ThreadId) =>
    Effect.acquireRelease(
      Effect.suspend(() => {
        if (inFlight.has(id)) {
          return Effect.fail(processFailed)
        }

        inFlight.add(id)

        return Effect.void
      }),
      () =>
        Effect.sync(() => {
          inFlight.delete(id)
        }),
    )

  const serve = Effect.fnUntraced(function* (request: ModelRequest) {
    const { threadId } = request

    yield* acquire(threadId)

    const installed = yield* version
    const signature = launchSignature(request, command.cwd)
    const parked = sessions.get(threadId)

    const state: ClaudeSession =
      parked && (yield* parked.process.isRunning) ? parked.state : { _tag: 'Retired' }

    const plan = planRequest(state, request, signature)
    let active = parked?.process

    yield* Effect.addFinalizer(() =>
      active ? active.interrupt.pipe(Effect.andThen(active.close)) : Effect.void,
    )

    sessions.delete(threadId)

    const launch = Effect.fnUntraced(function* () {
      const child = yield* startProcess(spawner, fs, owner, command, request)

      active = child

      return { child, exchange: makeExchange(child, request.tools) }
    })

    const start = Effect.gen(function* () {
      if (active) {
        yield* active.close
      }

      const session = yield* launch()

      const frames = supportsStructuredImport(installed)
        ? structuredHistory(request.messages, request.model)
        : undefined

      if (
        frames &&
        (yield* importHistory(
          session.child,
          session.exchange,
          frames,
          request.model,
          options.allowUsageCredits ?? false,
        ))
      ) {
        return session
      }

      const fallback = frames ? yield* session.child.close.pipe(Effect.andThen(launch())) : session
      const [single] = request.messages

      const content =
        request.messages.length === 1 && single?._tag === 'UserMessage'
          ? textBlock(single.text)
          : labeledHistory(request.messages)

      yield* fallback.child.write(userLine([content]))

      return fallback
    })

    const continuing =
      parked && plan._tag === 'Continue' ? { parked, input: plan.input } : undefined

    const { child, exchange } = continuing
      ? yield* resume(continuing.parked, continuing.input, request.tools)
      : yield* start

    return streamEpisode(
      child,
      request,
      exchange,
      continuing?.parked.held,
      options.allowUsageCredits ?? false,
      (items, held) => {
        sessions.set(threadId, {
          process: child,
          held,
          state: acknowledge(request, signature, items, held?.ids() ?? new Set()),
        })

        active = undefined
      },
    )
  })

  return ModelProvider.of({ stream: (request) => Stream.unwrap(serve(request)) })
})

export const claudeLayer = (options: ClaudeOptions = {}) =>
  Layer.effect(ModelProvider, makeProvider(options)).pipe(Layer.provide(BunServices.layer))
