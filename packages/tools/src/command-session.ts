import { KeepCellObserved } from '@harness/agent-loop/nested-waits'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import type { ToolStop } from '@harness/agent-loop/tool-registry'
import { Deferred, Effect, Result } from 'effect'

import type { BackgroundSession } from './background-commands.ts'
import type { CommandOutput } from './command-output.ts'
import { exitCode } from './command-process.ts'
import type { CommandExit, CommandProcess } from './command-process.ts'

const defaultOutputTokens = 10_000

export type CommandYieldOptions = {
  readonly yield_time_ms?: number
  readonly max_output_tokens?: number
}

export type CommandResult = {
  readonly output: string
  readonly originalTokenCount: number
  readonly truncatedTokens: number
  readonly wallTimeSeconds: number
} & (
  | { readonly _tag: 'Running'; readonly sessionId: number }
  | { readonly _tag: 'Exited'; readonly exitCode: number }
)

type SessionState =
  | { readonly _tag: 'Running'; readonly process: CommandProcess }
  | { readonly _tag: 'Exited'; readonly result: Result.Result<CommandExit, ToolFailure> }
  | { readonly _tag: 'Collected' }

export type Session = {
  readonly id: number
  readonly output: CommandOutput | BackgroundSession
  readonly ended: Deferred.Deferred<void>
  state: SessionState
}

export type ThreadSessions = Map<number, Session>

export const unknownSession = (id: number) =>
  new ToolFailure({ message: `Unknown session ID ${id}.` })

const collect = (sessions: ThreadSessions, session: Session) => {
  const previous = session.state

  session.state = { _tag: 'Collected' }

  sessions.delete(session.id)

  Deferred.doneUnsafe(session.ended, Effect.void)

  return previous
}

export const terminate = (sessions: ThreadSessions, session: Session) => {
  const previous = session.state._tag === 'Collected' ? session.state : collect(sessions, session)

  if (previous._tag === 'Running') {
    previous.process.kill()

    return previous.process.exited.then(
      () => undefined,
      () => undefined,
    )
  }

  return Promise.resolve()
}

export const read = (
  sessions: ThreadSessions,
  session: Session,
  started: number,
  options: CommandYieldOptions,
): Effect.Effect<CommandResult, ToolFailure> =>
  Effect.suspend<CommandResult, ToolFailure, never>(() => {
    const state = session.state

    if (state._tag === 'Collected' || session.output._tag !== 'Regular') {
      return Effect.fail(unknownSession(session.id))
    }

    const output = session.output.read(options.max_output_tokens ?? defaultOutputTokens)
    const result = { ...output, wallTimeSeconds: (performance.now() - started) / 1000 }

    if (state._tag === 'Running') {
      return Effect.succeed({ ...result, _tag: 'Running', sessionId: session.id })
    }

    collect(sessions, session)

    return Result.isFailure(state.result)
      ? Effect.fail(state.result.failure)
      : Effect.succeed({ ...result, _tag: 'Exited', exitCode: exitCode(state.result.success) })
  })

export const writeInput = (session: Session, chars: string) => {
  if (chars === '' || session.state._tag !== 'Running') {
    return Effect.void
  }

  const process = session.state.process

  const pending = (async () => process.write(chars))().then(
    (failure) => (failure ? Result.fail(failure) : Result.succeed(undefined)),
    () => Result.fail(new ToolFailure({ message: `Cannot write to session ${session.id}.` })),
  )

  return Effect.promise(() => pending).pipe(Effect.flatMap(Effect.fromResult))
}

export const wait = (
  session: Session,
  milliseconds: number,
  stop?: ToolStop,
  input: Effect.Effect<void, ToolFailure> = Effect.void,
) =>
  Effect.flatMap(KeepCellObserved, (keepObserved) =>
    keepObserved(
      milliseconds,
      Effect.raceFirst(
        input.pipe(Effect.andThen(Deferred.await(session.ended))),
        Effect.raceFirst(Effect.sleep(milliseconds), stop?.requested ?? Effect.never),
      ),
    ),
  )
