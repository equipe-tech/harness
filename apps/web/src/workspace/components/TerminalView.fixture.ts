import { ThreadId } from '@harness/contracts/ids'
import type { TerminalFrame } from '@harness/contracts/user-terminal'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Queue, Stream } from 'effect'
import { BrowserHost } from 'effect/ui/html'

import { defaultTerminal } from '../../settings/terminal-preferences.ts'
import { workspaceHttp, workspaceRequests } from '../../workspace-rpc.test-utils.ts'
import { TerminalInput } from '../services/TerminalInput.ts'
import { TerminalWatch } from '../services/TerminalWatch.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { TerminalView } from './TerminalView.ts'

const { body } = document
const calls: Array<string> = []

const record = (call: string) => {
  calls.push(call)

  body.dataset['calls'] = JSON.stringify(calls)
}

const on = (name: string, listener: () => void) => document.addEventListener(name, listener)

Effect.gen(function* () {
  const frames = yield* Queue.unbounded<TerminalFrame>()
  const resizes = yield* Queue.unbounded<boolean>()

  let interrupt: Effect.Effect<unknown> = Effect.void

  on('frame', () => Queue.offerUnsafe(frames, { _tag: 'Snapshot', run: 4, output: 'ready' }))

  on('needles', () =>
    Queue.offerUnsafe(frames, {
      _tag: 'Snapshot',
      run: 4,
      output: 'needle\r\nneedle\r\nneedle',
    }),
  )

  on('refuse', () => Queue.offerUnsafe(resizes, false))

  on('accept', () => Queue.offerUnsafe(resizes, true))

  on('interrupt', () => Effect.runFork(interrupt))

  const requests = workspaceRequests('WriteTerminal', 'ResizeTerminal')

  const client = workspaceHttp(requests).pipe(
    Layer.provide(
      requests.toLayer({
        WriteTerminal: ({ run, data }) => Effect.sync(() => record(`write ${run} ${data}`)),
        ResizeTerminal: () =>
          Effect.sync(() => record('resize')).pipe(
            Effect.andThen(Queue.take(resizes)),
            Effect.flatMap((accepted) =>
              accepted ? Effect.void : Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
            ),
          ),
      }),
    ),
  )

  yield* Effect.andThen(
    BrowserHost.mountEffect(
      TerminalView,
      {
        target: { id: ThreadId.make('alpha'), terminal: 'first' },
        name: 'Terminal 1',
        look: defaultTerminal,
      },
      body,
    ),
    Effect.never,
  ).pipe(
    Effect.provide(
      TerminalInput.layer.pipe(
        Layer.provideMerge(WorkspaceClient.layer),
        Layer.provide(client),
        Layer.merge(
          Layer.succeed(TerminalWatch, {
            list: () => Stream.never,
            screen: (_, interrupted) => {
              interrupt = interrupted

              return Stream.fromQueue(frames)
            },
          }),
        ),
      ),
    ),
  )
}).pipe(Effect.scoped, Effect.runFork)
