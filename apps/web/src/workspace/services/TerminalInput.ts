import type { TerminalTarget } from '@harness/contracts/user-terminal'
import { Context, Effect, FiberSet, Layer } from 'effect'

import { inputChunks } from '../terminal-input.ts'
import { WorkspaceClient } from './WorkspaceClient.ts'

type Typed = { readonly run: number; readonly data: string }

type Listener = (lost: boolean) => void

type Line = {
  readonly target: TerminalTarget
  readonly pending: Array<Typed>
  readonly listeners: Set<Listener>
  sending: boolean
  lost: boolean
}

const joined = (typed: ReadonlyArray<Typed>) => {
  const batches: Array<Typed> = []

  for (const { run, data } of typed) {
    const last = batches.at(-1)

    if (last?.run === run) {
      batches[batches.length - 1] = { run, data: last.data + data }
    } else {
      batches.push({ run, data })
    }
  }

  return batches.flatMap(({ run, data }) =>
    inputChunks(data).map((chunk) => ({ run, data: chunk })),
  )
}

export class TerminalInput extends Context.Service<
  TerminalInput,
  {
    readonly send: (target: TerminalTarget, typed: Typed) => void
    readonly watchLoss: (target: TerminalTarget, listener: Listener) => () => void
  }
>()('web/TerminalInput') {
  static readonly layer = Layer.effect(
    TerminalInput,
    Effect.gen(function* () {
      const client = yield* WorkspaceClient
      const fork = yield* FiberSet.makeRuntime()
      const lines = new Map<string, Line>()

      const lineOf = (target: TerminalTarget) =>
        lines.getOrInsertComputed(target.terminal, () => ({
          target,
          pending: [],
          listeners: new Set(),
          sending: false,
          lost: false,
        }))

      const report = (line: Line, lost: boolean) => {
        line.lost = lost

        for (const listener of line.listeners) {
          listener(lost)
        }
      }

      const release = (line: Line) => {
        if (!line.sending && !line.lost && line.listeners.size === 0) {
          lines.delete(line.target.terminal)
        }
      }

      const drain = (line: Line) =>
        Effect.gen(function* () {
          while (line.pending.length > 0) {
            const batch = joined(line.pending.splice(0))

            const sent = yield* Effect.forEach(
              batch,
              (typed) => client.WriteTerminal({ ...line.target, ...typed }),
              { discard: true },
            ).pipe(
              Effect.as(true),
              Effect.catchCause(() => Effect.succeed(false)),
            )

            report(line, !sent)
          }

          line.sending = false

          release(line)
        })

      return {
        send: (target, typed) => {
          const line = lineOf(target)

          line.pending.push(typed)

          if (!line.sending) {
            line.sending = true

            fork(drain(line))
          }
        },
        watchLoss: (target, listener) => {
          const line = lineOf(target)

          line.listeners.add(listener)

          listener(line.lost)

          return () => {
            line.listeners.delete(listener)

            release(line)
          }
        },
      }
    }),
  )
}
