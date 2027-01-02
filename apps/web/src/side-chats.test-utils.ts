import { RunId, ThreadId } from '@harness/contracts/ids'
import type { InputId } from '@harness/contracts/ids'
import type { StartSideChat } from '@harness/contracts/side-chat'
import type { EditThreadInput } from '@harness/contracts/thread-edit'
import type { ForkThread, InheritedConversation } from '@harness/contracts/thread-fork'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { SubmitThreadInput, ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Stream, SubscriptionRef } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Component } from 'effect/ui'

import { App } from './App.ts'
import { workspaceHttp, workspaceProtocol, workspaceRequests } from './workspace-rpc.test-utils.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { workspaceWatches } from './workspace/services/WorkspaceClient.ts'

export const parentId = ThreadId.make('parent')
export const otherId = ThreadId.make('other')
export const parentRun = RunId.make('run-parent')

const base = {
  project: '/work/harness',
  projectName: 'harness',
  provider: 'Codex',
  lastActivityAt: 1000,
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
  sequence: 2,
  runStartedAt: null,
} as const

export const parentThread: ThreadDetail = {
  ...base,
  id: parentId,
  title: 'Audit money rounding',
  status: 'Running',
  runId: parentRun,
  timeline: [
    { _tag: 'Message', sequence: 1, role: 'User', text: 'Audit the rounding.', sentAt: null },
    {
      _tag: 'Message',
      sequence: 2,
      role: 'Assistant',
      text: 'Totals round half to even.',
      sentAt: null,
    },
  ],
}

export const otherThread: ThreadDetail = {
  ...base,
  id: otherId,
  title: 'Import customers',
  status: 'Idle',
  timeline: [],
}

const requests = workspaceRequests(
  'GetThreadAlertPreviews',
  'GetThreadRules',
  'GetProviderUsage',
  'GetNewChat',
  'ListSkills',
  'MarkThreadRead',
  'SubmitThreadInput',
  'EditThreadInput',
  'GetThreadAttachment',
  'CancelThreadRun',
  'StartSideChat',
  'ChangeSideChat',
  'DeleteSideChat',
  'ForkThread',
  'GetInheritedConversation',
)

type SideRequest =
  | { readonly _tag: 'Start'; readonly request: StartSideChat }
  | { readonly _tag: 'Submit'; readonly request: SubmitThreadInput }
  | { readonly _tag: 'Edit'; readonly request: EditThreadInput }
  | { readonly _tag: 'Cancel'; readonly id: ThreadId }
  | { readonly _tag: 'Change'; readonly id: ThreadId; readonly change: string }
  | { readonly _tag: 'Delete'; readonly id: ThreadId }
  | { readonly _tag: 'Fork'; readonly request: ForkThread }

const startedDetail = ({
  parent,
  id,
  inputId,
  text,
  access,
  model,
  thinking,
  speed,
}: StartSideChat): ThreadDetail => ({
  ...base,
  id,
  title: text.split('\n')[0] ?? text,
  status: 'Running',
  runId: RunId.make(`run-${id}`),
  coordinator: parent,
  sideChat: { access },
  model,
  thinking,
  speed,
  sequence: 1,
  timeline: [{ _tag: 'Message', sequence: 1, role: 'User', text, sentAt: null, inputId }],
})

export const unanswered = (request: StartSideChat): ThreadDetail => {
  const { runId: _run, ...started } = startedDetail(request)

  return { ...started, title: 'Untitled thread', status: 'Idle', sequence: 0, timeline: [] }
}

export const answered = (thread: ThreadDetail, text: string): ThreadDetail => {
  const { runId: _run, ...ended } = thread
  const sequence = thread.sequence + 1

  return {
    ...ended,
    status: 'Done',
    alert: { kind: 'Done', sequence },
    sequence,
    timeline: [
      ...thread.timeline,
      { _tag: 'Message', sequence, role: 'Assistant', text, sentAt: null },
    ],
  }
}

const forkedDetail = ({ id, title, thread, response }: ForkThread): ThreadDetail => ({
  ...base,
  id,
  title,
  status: 'Idle',
  inherited: { thread: response?.thread ?? thread, forked: true },
  sequence: 0,
  timeline: [],
})

type StartOutcome = 'Reply' | 'Lose' | 'Refuse' | 'Down' | 'Gone'

type Answers = {
  readonly starts?: ((request: StartSideChat) => Effect.Effect<StartOutcome>) | undefined
  readonly prepares?: Effect.Effect<void> | undefined
  readonly beforeThreadWatch?: ((id: ThreadId) => Effect.Effect<void>) | undefined
  readonly changes?: Effect.Effect<void, WorkspaceError> | undefined
  readonly forks?: ((request: ForkThread) => Effect.Effect<void, WorkspaceError>) | undefined
  readonly edits?: ((request: EditThreadInput) => Effect.Effect<void, WorkspaceError>) | undefined
  readonly lists?: Effect.Effect<void> | undefined
  readonly inherited?: InheritedConversation | undefined
  readonly deletes?: ((id: ThreadId) => Effect.Effect<void, WorkspaceError>) | undefined
}

const unavailable = new WorkspaceError({ reason: 'Unavailable' })

export const sideChatServer = (
  threads: ReadonlyArray<ThreadDetail>,
  {
    starts = () => Effect.succeed('Reply'),
    prepares,
    beforeThreadWatch,
    changes = Effect.void,
    deletes = () => Effect.void,
    forks = () => Effect.void,
    edits = () => Effect.void,
    lists = Effect.void,
    inherited = [],
  }: Answers = {},
) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope
    const connected = yield* SubscriptionRef.make(true)
    const details = yield* SubscriptionRef.make(threads)
    const received: Array<SideRequest> = []
    const announced: Array<number> = []

    const edit = (id: ThreadId, change: (thread: ThreadDetail) => ThreadDetail) =>
      SubscriptionRef.update(details, (current) =>
        current.map((thread) => (thread.id === id ? change(thread) : thread)),
      )

    const start = (request: StartSideChat) =>
      Effect.gen(function* () {
        received.push({ _tag: 'Start', request })

        const placed = (row?: ThreadDetail) =>
          SubscriptionRef.update(details, (current) => [
            ...current.filter(({ id }) => id !== request.id),
            ...(row ? [row] : []),
          ])

        if (prepares) {
          yield* placed(unanswered(request))

          yield* prepares
        }

        const outcome = yield* starts(request)

        if (outcome === 'Reply' || outcome === 'Lose') {
          yield* placed(startedDetail(request))
        } else if (prepares) {
          yield* placed()
        }

        return outcome === 'Reply' || outcome === 'Gone'
          ? request.id
          : yield* outcome === 'Refuse'
              ? new WorkspaceError({ reason: 'InvalidInput' })
              : unavailable
      })

    const submitted = (request: SubmitThreadInput): Effect.Effect<InputId> =>
      Effect.sync(() => {
        received.push({ _tag: 'Submit', request })

        return request.inputId
      })

    const http = workspaceHttp(requests).pipe(
      Layer.provide(
        requests.toLayer({
          GetThreadAlertPreviews: ({ keys }) => {
            announced.push(...keys.map(({ sequence }) => sequence))

            return Effect.succeed(keys.map((key) => ({ ...key, text: null })))
          },
          GetThreadRules: () =>
            Effect.succeed({ inactivityDays: null, merged: false, coordination: true }),
          GetProviderUsage: () => Effect.succeed({ accounts: [] }),
          GetNewChat: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
          ListSkills: () => Effect.succeed([]),
          MarkThreadRead: () => Effect.void,
          SubmitThreadInput: submitted,
          EditThreadInput: (request) => {
            received.push({ _tag: 'Edit', request })

            return Effect.as(edits(request), request.inputId)
          },
          GetThreadAttachment: ({ attachmentId }) =>
            Effect.succeed({
              attachment: {
                id: attachmentId,
                name: 'plan.png',
                mediaType: 'image/png',
                size: 1,
                sha256: 'a'.repeat(64),
              },
              bytes: new Uint8Array([1]),
            }),
          CancelThreadRun: ({ id }) =>
            Effect.sync(() => {
              received.push({ _tag: 'Cancel', id })
            }),
          StartSideChat: start,
          ChangeSideChat: ({ id, change }) => {
            received.push({ _tag: 'Change', id, change: change._tag })

            const applied = edit(id, (thread) => {
              const { coordinator, sideChat = { access: 'ReadOnly' as const }, ...own } = thread
              const { finishedAt: _finished, ...open } = sideChat

              switch (change._tag) {
                case 'OpenAsThread':
                  return own
                case 'SetAccess':
                  return { ...thread, sideChat: { ...sideChat, access: change.access } }
                case 'Finish':
                  return { ...thread, sideChat: { ...open, finishedAt: 1 } }
                case 'Reopen':
                  return { ...own, ...(coordinator && { coordinator }), sideChat: open }
              }
            })

            return Effect.andThen(changes, applied)
          },
          GetInheritedConversation: () => Effect.succeed(inherited),
          ForkThread: (request) =>
            Effect.gen(function* () {
              received.push({ _tag: 'Fork', request })

              yield* lists.pipe(
                Effect.andThen(
                  SubscriptionRef.update(details, (current) =>
                    current.some(({ id }) => id === request.id)
                      ? current
                      : [...current, forkedDetail(request)],
                  ),
                ),
                Effect.forkIn(scope),
              )

              yield* forks(request)

              return request.id
            }),
          DeleteSideChat: ({ id }) => {
            received.push({ _tag: 'Delete', id })

            return Effect.andThen(
              deletes(id),
              SubscriptionRef.update(details, (current) =>
                current.filter((thread) => thread.id !== id),
              ),
            )
          },
        }),
      ),
    )

    const drops = SubscriptionRef.changes(connected).pipe(
      Stream.filter((up) => !up),
      Stream.flatMap(() => Stream.fail(unavailable)),
    )

    const watched = Stream.merge(SubscriptionRef.changes(details), drops)

    const watches = workspaceWatches(
      workspaceProtocol(
        Stream.map(watched, (current) => ({ preview: false, threads: current })),
        (id) =>
          (beforeThreadWatch ? watched.pipe(Stream.onStart(beforeThreadWatch(id))) : watched).pipe(
            Stream.flatMap((current) => {
              const thread = current.find((entry) => entry.id === id)

              return thread === undefined
                ? Stream.fail(new WorkspaceError({ reason: 'NotFound' }))
                : Stream.succeed(thread)
            }),
          ),
      ),
      { token: () => undefined, lock: () => undefined },
    )

    const app = (store: Layer.Layer<KeyValueStore.KeyValueStore> = KeyValueStore.layerMemory) =>
      App.pipe(
        Component.provide(
          Layer.mergeAll(
            http,
            watches,
            RememberThread.toLayer(() => Effect.void),
            store,
          ),
        ),
      )

    const connect = (up: boolean) => SubscriptionRef.set(connected, up)

    return { app, edit, connect, received, announced }
  })
