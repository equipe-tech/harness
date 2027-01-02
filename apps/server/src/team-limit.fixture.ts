import type { ProviderEvent } from '@harness/agent-loop/model-provider'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { Context, Effect, Layer, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import {
  responseEnded,
  scriptedProvider,
  toolCall,
  withOtherProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { pollUntil, reply, tagged } from './scenario.test-utils.ts'
import { openedTeam } from './team-stop.fixture.ts'
import { ended } from './thread-requests.events.fixture.ts'
import { requestServer } from './thread-requests.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'

export const resetsAt = 10_000

type Reading = {
  readonly provider?: 'Claude' | 'Codex'
  readonly account?: string
  readonly window?: number | string
  readonly resetsAt?: number
  readonly observedAt?: number
}

const reading = (usedPercent: number, options: Reading = {}) => ({
  provider: 'Codex',
  account: 'work',
  window: 300,
  resetsAt,
  observedAt: 0,
  ...options,
  usedPercent,
})

export const observes =
  (usedPercent: number, options?: Reading): Turn =>
  () =>
    Stream.make<ReadonlyArray<ProviderEvent>>(
      toolCall('missing', `call-${usedPercent}`),
      { _tag: 'QuotaObserved', observation: reading(usedPercent, options) },
      responseEnded('ToolUse'),
    )

const accounts = [
  { provider: 'Codex', id: 'work', label: 'Work' },
  { provider: 'Codex', id: 'spare', label: 'Spare' },
  { provider: 'Claude', id: 'max', label: 'Max' },
] as const

const limitedProvider = (turns: ReadonlyMap<ThreadId, ReadonlyArray<Turn>>, other: Turn) => {
  const left = new Map(Array.from(turns, ([id, script]) => [id, [...script]]))

  const scripted = scriptedProvider(
    Array.from(
      { length: 32 },
      (): Turn => (model) => (left.get(model.threadId)?.shift() ?? other)(model),
    ),
    withOtherProvider.map((model) => ({ ...model, contextWindow: 200_000 })),
  )

  const layer = Layer.effect(
    ModelProvider,
    Effect.map(ModelProvider, (provider) => ({
      ...provider,
      accounts: () => Effect.succeed(accounts),
    })),
  ).pipe(Layer.provide(scripted.layer))

  return { ...scripted, layer }
}

const ticking = <A, E>(work: Effect.Effect<A, E>) =>
  Effect.raceFirst(
    work,
    TestClock.adjust('25 millis').pipe(
      Effect.andThen(TestClock.withLive(Effect.sleep('5 millis'))),
      Effect.forever,
    ),
  )

export const limitedTeam = Effect.gen(function* () {
  const team = yield* openedTeam
  const { database, directory, group, plan, project, room, source, sql, store } = team

  yield* store.append(source, ended(plan('open').runId))

  const ledger = Context.get(yield* Layer.build(QuotaLedger.sqlite(database)), QuotaLedger)

  const serve = Effect.fnUntraced(function* (
    turns: ReadonlyMap<ThreadId, ReadonlyArray<Turn>> = new Map(),
    other: Turn = reply('Done.'),
  ) {
    const provider = limitedProvider(turns, other)

    const server = yield* requestServer(
      database,
      directory,
      provider,
      undefined,
      undefined,
      undefined,
      {
        teamPlanning: true,
        quota: {
          models: withOtherProvider,
          usage: () => Effect.die('The team limit reads no account'),
        },
      },
    )

    const requestsOf = (id: ThreadId) =>
      provider.requests.filter(({ threadId }) => threadId === id).length

    return {
      ...server,
      provider,
      requestsOf,
      limit: (percent: number | null) =>
        server.rooms.change({ project, group, action: { _tag: 'SetLimit', room, percent } }),
      stop: () => ticking(server.teamStop.stop({ project, group, room })),
      send: (id: ThreadId, name: string) =>
        server.execution.submit({ id, inputId: InputId.make(name), text: 'Continue the work.' }),
      resume: (id: ThreadId, name: string) =>
        server.execution.submit({ id, inputId: InputId.make(name), text: '', continuation: true }),
      settled: (id: ThreadId, tag: 'RunEnded' | 'RunPaused', count = 1) =>
        TestClock.withLive(
          pollUntil(
            store.read(id),
            (events) =>
              tagged(events, tag).length === count &&
              (tag === 'RunPaused' || !server.execution.agentBusy(id)),
          ),
        ),
    }
  })

  return {
    ...team,
    serve,
    observe: (usedPercent: number, options?: Reading) =>
      ledger.observe(reading(usedPercent, options)),
    useClaude: (id: ThreadId) => sql`UPDATE threads SET model = 'stub-claude' WHERE id = ${id}`,
  }
})
