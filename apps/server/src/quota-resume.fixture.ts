import { ModelProvider } from '@harness/agent-loop/model-provider'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ProviderUsage } from '@harness/contracts/provider-account'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import {
  ThreadCatalog,
  threadCatalogLayer,
  makeThreadAuthority,
} from '@harness/thread-runtime/thread-runtime'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { makeCheckoutRecovery } from './checkout-recovery.ts'
import type { QuotaSources } from './quota-resume.ts'
import { threadProject } from './scenario.test-utils.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

export const runId = RunId.make('limited')
export const inputId = InputId.make('initial')
export const work = { id: 'work', label: 'Work', provider: 'Codex' } as const
export const schedule = { _tag: 'Schedule', resetsAt: 2000 } as const
export const blocked = { window: 300, usedPercent: 100, resetsAt: 2000, observedAt: 0 }
export const available = { window: 300, usedPercent: 3, resetsAt: 90_000, observedAt: 2000 }

export const limited: ProviderUsage = {
  accounts: [
    { ...work, id: 'other', windows: [{ ...blocked, resetsAt: 5000 }] },
    { ...work, windows: [blocked, { ...blocked, window: 60, resetsAt: 1000 }] },
  ],
}

export const refreshed: ProviderUsage = {
  accounts: [{ ...work, windows: [available, { ...available, window: 60 }] }],
}

export const recover: QuotaSources['usage'] = (force) => Effect.succeed(force ? refreshed : limited)

export const answer = () => Stream.make(assistantText('Continued.'), responseEnded())

export const fixture = Effect.fnUntraced(function* (
  usage: QuotaSources['usage'],
  provider: ReturnType<typeof scriptedProvider> = scriptedProvider([answer]),
  beforePause: ReadonlyArray<ThreadEventData> = [],
  kind: 'Thread' | 'SideChat' = 'Thread',
  {
    connecting = Effect.void,
    intercept,
  }: {
    readonly connecting?: Effect.Effect<void>
    readonly intercept?: (authority: ThreadAuthority) => Partial<ThreadAuthority>
  } = {},
) {
  const { database, id: parent, cwd, fs, directory } = yield* threadProject
  const catalog = yield* Layer.build(threadCatalogLayer(database))
  const id = kind === 'Thread' ? parent : ThreadId.make('side')

  if (kind === 'SideChat') {
    yield* Context.get(catalog, ThreadCatalog).sideChats.create({
      id,
      parent,
      through: 0,
      access: 'ReadOnly',
      settings: { model: 'stub', thinking: 'low', speed: 'standard' },
      account: null,
    })
  }

  const recovery = yield* makeCheckoutRecovery(
    Context.get(catalog, ThreadCatalog),
    fs,
    () => directory,
  )

  const service = yield* Effect.provide(ModelProvider, provider.layer)

  const connected = Layer.succeed(ModelProvider, {
    ...service,
    accounts: () => Effect.succeed([work]),
  })

  const authority = yield* makeThreadAuthority

  const start = Layer.build(
    threadExecutionLayer(
      database,
      {
        ...authority,
        get revision() {
          return authority.revision
        },
        ...intercept?.(authority),
      },
      () => Layer.unwrap(Effect.as(connecting, connected)),
      Layer.succeedContext(catalog),
      directory,
      undefined,
      undefined,
      { models: service.models, usage },
      recovery,
    ),
  ).pipe(Effect.map(Context.get(ThreadExecution)))

  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
  const reader = yield* WorkspaceReader.pipe(Effect.provide(localWorkspace(database, authority)))

  const history: ReadonlyArray<ThreadEventData> = [
    {
      _tag: 'InputQueued',
      inputId,
      text: 'Work',
      delivery: 'Interrupt',
      attachments: [],
      mentions: [],
    },
    { _tag: 'InputAccepted', inputId, runId },
    { _tag: 'ProviderAccountBound', account: work.id, runId },
    ...beforePause,
    { _tag: 'RunPaused', runId, reason: 'UsageLimitReached', message: 'Limited.' },
  ]

  const target = { id, runId, stopSequence: history.length }
  const seed = store.appendBatch(id, history)
  const detail = reader.GetThread({ id })
  const events = store.read(id)
  const request = { ...target, change: schedule }

  return {
    start,
    authority,
    seed,
    target,
    request,
    detail,
    events,
    database,
    provider,
    store,
    reader,
    cwd,
    fs,
  }
})
