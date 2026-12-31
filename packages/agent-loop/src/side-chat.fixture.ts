import type { CaptainRole } from '@harness/contracts/captain'
import { ThreadId } from '@harness/contracts/ids'
import type { SideChatAccess } from '@harness/contracts/side-chat'
import { Context, Effect, Layer, Option } from 'effect'

import { agentLoopLayer } from './agent-loop.fixture.ts'
import type { scriptedProvider } from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { inheritedHistories } from './inherited-history.ts'
import { ParentThreads } from './parent-threads.ts'
import type { Inheritance } from './parent-threads.ts'
import { TaskDelegation } from './task-delegation.ts'
import { ThreadCoordination } from './thread-coordination.ts'
import { projectThreadRun } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'
import { ToolRegistry } from './tool-registry.ts'
import type { Tool } from './tool-registry.ts'

export const side = ThreadId.make('side')

const coordination = Layer.succeed(ThreadCoordination, {
  allowed: () => Effect.succeed('Requests'),
  execute: () => Effect.succeed('{"status":"sent"}'),
})

type Place = {
  readonly inherited?: Inheritance
  readonly sideChat?: SideChatAccess
  readonly captain?: CaptainRole
}

type Turn = (
  thread: ThreadId,
  text: string,
  place?: Place,
) => Effect.Effect<void, Effect.Error<ReturnType<AgentLoop['Service']['run' | 'submit']>>>

const storedParents = (links: ReadonlyMap<ThreadId, Inheritance>) =>
  Layer.effect(
    ParentThreads,
    Effect.gen(function* () {
      const store = yield* ThreadStore

      return ParentThreads.of({
        history: inheritedHistories({
          read: store.read,
          linkOf: (id) => Effect.succeed(Option.some(links.get(id) ?? null)),
        }),
        lastRun: ({ from, through }) =>
          Effect.map(store.read(from), (events) => {
            const inherited = events.filter(({ sequence }) => sequence <= through)
            const { lastRunId: runId } = projectThreadRun(inherited)

            return runId && { runId, events: inherited }
          }),
        status: () => Effect.succeed({ status: 'Running', through: 42 }),
      })
    }),
  )

export const sideChatScenario = <A, E>(
  provider: ReturnType<typeof scriptedProvider>,
  tools: ReadonlyArray<Tool>,
  program: (turn: Turn) => Effect.Effect<A, E, ThreadStore | ParentThreads>,
  links: ReadonlyMap<ThreadId, Inheritance> = new Map(),
) =>
  Effect.gen(function* () {
    const services = yield* Effect.context<ThreadStore | ParentThreads>()

    const turn: Turn = (thread, text, place = {}) =>
      Effect.gen(function* () {
        const loop = yield* AgentLoop

        yield* loop.submit(thread, text, 'Interrupt')

        yield* loop.run(thread)
      }).pipe(
        Effect.provide(
          agentLoopLayer({
            provider: provider.layer,
            registry: ToolRegistry.layer(tools),
            settings: {
              model: 'stub',
              thinking: 'low',
              speed: 'fast',
              systemPrompt: 'Fixture prompt',
              ...place,
            },
            store: Layer.succeed(ThreadStore, Context.get(services, ThreadStore)),
          }).pipe(
            Layer.provide([TaskDelegation.layer(), coordination, Layer.succeedContext(services)]),
          ),
        ),
        Effect.scoped,
      )

    return yield* program(turn)
  }).pipe(
    Effect.provide(storedParents(links).pipe(Layer.provideMerge(ThreadStore.sqlite(':memory:')))),
    Effect.scoped,
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
