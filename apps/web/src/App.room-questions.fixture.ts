import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { RoomFailure, RoomPage, RoomPost } from '@harness/contracts/room'
import { ThreadDetail, Workspace, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type {
  PendingQuestion,
  SubmitThreadInput,
  ThreadSummary,
} from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Schema, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { AsyncResult } from 'effect/reactivity'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { HtmlPlay } from 'effect/ui/html/testing'
import { Story, TestHost } from 'effect/ui/testing'

import { listedThread } from './app-queries.ts'
import { roomQueries } from './app-room-queries.ts'
import { roomSubscriptions } from './app-room-subscriptions.ts'
import { chatView } from './app-sheet.ts'
import { AppMessage, AppModel, initialModel } from './app-state.ts'
import { App } from './App.ts'
import { post } from './room-post.fixture.ts'
import { openPage, roomId } from './room-posts.fixture.ts'
import { defaultPreferences } from './settings/preferences.ts'
import { workspaceHttp, workspaceProtocol, workspaceRequests } from './workspace-rpc.test-utils.ts'
import { roomReconnecting } from './workspace/components/RoomMembers.ts'
import { roomPanel } from './workspace/components/RoomPanel.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { roomCommandLayer } from './workspace/room-commands.ts'
import { roomMembers } from './workspace/room-members.ts'
import { onScreenRoom, roomKey } from './workspace/room-panel.ts'
import { SaveRoomDraft } from './workspace/saved-room-drafts.ts'
import { WatchedRoom } from './workspace/services/RoomWatch.ts'
import { TimelinePositions } from './workspace/services/TimelinePositions.ts'
import { WorkspaceClient, workspaceWatches } from './workspace/services/WorkspaceClient.ts'
import { openedRoom } from './workspace/worker-panel.ts'

export const target = { project: '/project', group: 'group' }

export const asking = (name: string, position: number, sequence = 4): ThreadDetail => ({
  id: ThreadId.make(name),
  title: name,
  project: target.project,
  projectName: 'Project',
  group: { id: target.group, name: 'Checkout' },
  provider: 'Codex',
  status: 'Waiting',
  alert: { kind: 'Waiting', sequence, count: 1 },
  position,
  lastActivityAt: 0,
  sequence,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
  pendingQuestion: {
    runId: RunId.make(name),
    toolCallId: ToolCallId.make(`ask-${name}-${sequence}`),
    questions: [
      {
        field: 'MultipleChoice',
        question: `Which engines for ${name}?`,
        options: [{ label: 'Postgres' }, { label: 'SQLite' }],
      },
    ],
  },
})

export const listing = (threads: ReadonlyArray<ThreadSummary>): Workspace => ({
  preview: false,
  rooms: [target],
  threads,
})

const Props = Schema.Struct({
  initial: AppModel,
  workspace: Workspace,
  thread: ThreadDetail,
  details: Schema.Array(ThreadDetail),
  manual: Schema.optionalKey(Schema.Boolean),
  watched: Schema.optionalKey(WatchedRoom),
  reconnecting: Schema.optionalKey(Schema.Boolean),
})

const givenPanel = (
  { workspace, thread, details, reconnecting, watched }: typeof Props.Type,
  model: AppModel,
) => {
  const props = { selected: thread.id }

  const scope = {
    model,
    props,
    queries: { workspace: AsyncResult.success(workspace), thread: AsyncResult.success(thread) },
  }

  const question = roomQueries.memberQuestion.args(scope)

  const pending: PendingQuestion | undefined = !question
    ? undefined
    : details.find(
        (detail) => detail.id === question.thread && detail.sequence === question.sequence,
      )?.pendingQuestion

  const page = { room: roomId, posts: [], hasOlder: false, total: 0 }

  return Story.start(App, props).given(model, {
    workspace,
    ...(!model.composing && (model.selected ?? thread.id) === thread.id && { thread }),
    ...(pending && { memberQuestion: pending }),
    ...(onScreenRoom(model) && {
      room: watched ?? {
        _tag: 'Opened',
        ...page,
        firstPage: page,
        settings: { collaboration: true },
        ...(reconnecting && { reconnecting: true }),
      },
    }),
  })
}

const panel = Html.component({
  name: 'RoomQuestionsFixture',
  props: Props,
  model: AppModel,
  message: AppMessage,
}).make({
  init: ($) => $.props.initial,
  update: ($, message) => {
    const next = App.update(
      $.model,
      message,
      { selected: $.props.thread.id },
      givenPanel($.props, $.model).results,
    )

    return $.set(next.model).run(...next.commands)
  },
  subscriptions: ({ model, props }) =>
    props.manual ? [] : roomSubscriptions(model, givenPanel(props, model).queries),
  view: (h, model) => {
    const { workspace, thread } = h.props
    const { queries } = givenPanel(h.props, model)
    const state = { ...model, selected: model.selected ?? thread.id }

    const current = model.workerPanel.room ?? target

    const view = {
      key: roomKey(current),
      target: current,
      workspace,
      members: roomMembers(workspace.threads, current, state.archives),
      state,
      queries,
      reconnecting: roomReconnecting(queries),
    }

    return h.div.children(
      h.main
        .class('sheet')
        .children(
          chatView(
            h,
            queries.workspace,
            queries.thread,
            state,
            undefined,
            { files: AsyncResult.initial(), skills: AsyncResult.initial() },
            listedThread(queries.workspace, state.selected),
            undefined,
          ),
        ),
      onScreenRoom(state) && roomPanel(h, view, undefined),
    )
  },
})

const requests = workspaceRequests('SubmitThreadInput', 'ReadRoomPosts', 'PostToRoom')

const questionPanel = (
  submit: (
    request: SubmitThreadInput,
  ) => Effect.Effect<SubmitThreadInput['inputId'], WorkspaceError>,
  postReply: Effect.Effect<RoomPost, RoomFailure>,
  older?: RoomPage,
) =>
  panel.pipe(
    Component.provide(Layer.merge(SaveRoomDraft.layer, roomCommandLayer)),
    Component.provide(WorkspaceClient.layer),
    Component.provide(
      Layer.mergeAll(
        workspaceHttp(requests).pipe(
          Layer.provide(
            requests.toLayer({
              SubmitThreadInput: submit,
              ReadRoomPosts: () =>
                older
                  ? Effect.succeed(older)
                  : Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
              PostToRoom: () => postReply,
            }),
          ),
        ),
        workspaceWatches(
          workspaceProtocol(Stream.never, () => Stream.never),
          {
            token: () => undefined,
            lock: () => undefined,
          },
        ),
        RememberThread.toLayer(() => Effect.void),
        TimelinePositions.layer,
        KeyValueStore.layerMemory,
      ),
    ),
  )

export const roomProps = (
  thread: ThreadDetail,
  details: ReadonlyArray<ThreadDetail>,
): typeof Props.Type => {
  const model = initialModel(defaultPreferences, null, {})

  return {
    initial: {
      ...model,
      sidebarNow: 180_000,
      workerPanel: openedRoom(model.workerPanel, target),
    },
    workspace: listing(details),
    details,
    thread,
  }
}

export const roomRetryPages = (api: ThreadDetail, saved: RoomPost, other: RoomPost) => {
  const page = openPage({ room: roomId, posts: [saved, other], hasOlder: false, total: 2 })
  const props = { ...roomProps(api, [api]), watched: page }
  const key = roomKey(target)
  const recent = openPage({ room: roomId, posts: [other], total: 2, hasOlder: true })
  const reconnected = { ...recent, generation: 1 }
  const prefix = { ...page, firstPage: recent.firstPage, generation: 1 }

  const history = {
    ...props,
    initial: {
      ...props.initial,
      rooms: {
        ...props.initial.rooms,
        older: { key, room: roomId, before: 2, posts: [saved], hasMore: false, status: 'Idle' },
      },
    },
    watched: recent,
  } satisfies typeof props

  const heldPosts = [
    { source: 'older page', initial: history, restored: reconnected },
    { source: 'stream prefix', initial: props, restored: prefix },
  ]

  const freshPage = (first: RoomPost, generation: number) => ({
    ...props,
    watched: {
      ...openPage({ room: roomId, posts: [first, other], total: 2, hasOlder: false }),
      generation,
    },
  })

  const question: RoomPost = { ...saved, deliveries: [{ thread: api.id, state: 'Question' }] }
  const refreshed = freshPage(question, 1)
  const newest = [other, post(3)]

  const moved = {
    ...props,
    watched: {
      ...refreshed.watched,
      posts: [question, ...newest],
      total: 3,
      firstPage: { room: roomId, posts: newest, total: 3, hasOlder: true },
      generation: 2,
    },
  }

  return { page, props, key, recent, reconnected, history, heldPosts, freshPage, refreshed, moved }
}

type PostResult = 'Busy' | 'Unavailable' | RoomFailure | RoomPost

export const mountRoom = (
  props: typeof Props.Type,
  result: PostResult | (() => PostResult) = 'Unavailable',
  holdResend?: Deferred.Deferred<void>,
  older?: RoomPage,
) =>
  Effect.gen(function* () {
    const requests: Array<SubmitThreadInput> = []
    const gate = yield* Deferred.make<void, WorkspaceError>()

    const outcome = Effect.suspend(() => {
      const value = typeof result === 'function' ? result() : result
      const reply = typeof value === 'string' ? new WorkspaceError({ reason: value }) : value

      return 'id' in reply ? Effect.succeed(reply) : Effect.fail(reply)
    })

    const panel = questionPanel(
      (request) => {
        requests.push(request)

        return Effect.as(Deferred.await(gate), request.inputId)
      },
      holdResend ? Effect.andThen(Deferred.await(holdResend), outcome) : outcome,
      older,
    )

    const play = yield* HtmlPlay.make(panel, props)

    return { play, gate, requests }
  })

export const runRoom = <A, E>(
  effect: Effect.Effect<A, E, Effect.Services<ReturnType<typeof mountRoom>>>,
) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
