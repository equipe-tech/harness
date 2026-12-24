import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { Question } from '@harness/contracts/question'
import type { ThreadLifecycle } from '@harness/contracts/thread-lifecycle'
import { WorkspaceRpc } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Stream, SubscriptionRef } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { RpcGroup } from 'effect/rpc'
import { BrowserHost } from 'effect/ui/html'

import { App } from './App.ts'
import { workspaceHttp, workspaceProtocol } from './workspace-rpc.test-utils.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { workspaceWatches } from './workspace/services/WorkspaceClient.ts'

const finished = (name: string, lastActivityAt: number): ThreadDetail => ({
  id: ThreadId.make(name),
  project: '/work',
  projectName: 'Work',
  title: name,
  provider: 'Codex',
  status: 'Done',
  alert: { kind: 'Done', sequence: 1 },
  lastActivityAt,
  sequence: 1,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
})

const asking = (name: string, lastActivityAt: number, question: Question): ThreadDetail => ({
  ...finished(name, lastActivityAt),
  status: 'Waiting',
  alert: { kind: 'Waiting', sequence: 1, count: 1 },
  runId: RunId.make(name),
  pendingQuestion: {
    runId: RunId.make(name),
    toolCallId: ToolCallId.make(name),
    questions: [question],
  },
})

const threads = [
  asking('Column', 1, { field: 'ShortText', question: 'Which column?', options: [] }),
  asking('Layout', 2, {
    field: 'SingleChoice',
    question: 'Which layout?',
    options: [{ label: 'Split' }, { label: 'Centered' }],
  }),
  finished('Notes', 3),
  finished('Schema', 4),
]

const requests = RpcGroup.make(
  ...Array.from(WorkspaceRpc.requests.values()).filter(
    (rpc) =>
      rpc._tag === 'GetProviderUsage' ||
      rpc._tag === 'MarkThreadRead' ||
      rpc._tag === 'GetThreadAlertPreviews' ||
      rpc._tag === 'SubmitThreadInput' ||
      rpc._tag === 'ChangeThreadLifecycle',
  ),
)

const settle = Effect.callback<void>((resume) => {
  document.addEventListener('settle', () => resume(Effect.void), { once: true })
})

Effect.gen(function* () {
  const live = yield* SubscriptionRef.make<Workspace>({ threads, preview: false })

  const change = (id: ThreadId, update: Partial<ThreadDetail>) =>
    SubscriptionRef.update(live, (workspace) => ({
      ...workspace,
      threads: workspace.threads.map((row) => (row.id === id ? { ...row, ...update } : row)),
    }))

  const client = workspaceHttp(requests).pipe(
    Layer.provide(
      requests.toLayer({
        GetProviderUsage: () => Effect.succeed({ accounts: [] }),
        MarkThreadRead: () => Effect.void,
        GetThreadAlertPreviews: () => Effect.succeed([]),
        SubmitThreadInput: ({ id, inputId }) =>
          Effect.as(change(id, { status: 'Running', alert: null }), inputId),
        ChangeThreadLifecycle: ({ id }) => {
          const lifecycle: ThreadLifecycle = { state: 'Completed', revision: id, at: 1 }

          return settle.pipe(Effect.andThen(change(id, { lifecycle })), Effect.as(lifecycle))
        },
      }),
    ),
  )

  const protocol = workspaceProtocol(SubscriptionRef.changes(live), (id) =>
    Stream.concat(Stream.fromIterable(threads.filter((thread) => thread.id === id)), Stream.never),
  )

  yield* Effect.andThen(
    BrowserHost.mountEffect(App, { selected: ThreadId.make('Column') }, document.body),
    Effect.never,
  ).pipe(
    Effect.provide([
      client,
      workspaceWatches(protocol, { token: () => undefined, lock: () => undefined }),
      RememberThread.toLayer(() => Effect.void),
      KeyValueStore.layerMemory,
    ]),
  )
}).pipe(Effect.scoped, Effect.runFork)
