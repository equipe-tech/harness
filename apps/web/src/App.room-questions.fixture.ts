import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import type {
  PendingQuestion,
  SubmitThreadInput,
  ThreadSummary,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { AsyncResult } from 'effect/reactivity'
import { Component } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Story } from 'effect/ui/testing'

import { listedThread } from './app-queries.ts'
import { roomQueries } from './app-room-queries.ts'
import { chatView } from './app-sheet.ts'
import { AppMessage, AppModel, initialModel } from './app-state.ts'
import { App } from './App.ts'
import { defaultPreferences } from './settings/preferences.ts'
import { workspaceHttp, workspaceProtocol, workspaceRequests } from './workspace-rpc.test-utils.ts'
import { roomGlance, roomMemberList } from './workspace/components/RoomMembers.ts'
import { RoomHeading } from './workspace/components/RoomPanel.ts'
import { roomQuestions } from './workspace/components/RoomQuestions.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { roomMembers } from './workspace/room-members.ts'
import { onScreenRoom, roomKey } from './workspace/room-panel.ts'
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
  reconnecting: Schema.optionalKey(Schema.Boolean),
})

const givenPanel = (
  { workspace, thread, details, reconnecting }: typeof Props.Type,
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

  const page = { posts: [], hasOlder: false, total: 0 }

  return Story.start(App, props).given(model, {
    workspace,
    thread,
    ...(pending && { memberQuestion: pending }),
    ...(onScreenRoom(model) && {
      room: {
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
  view: (h, model) => {
    const { workspace, thread } = h.props
    const { queries } = givenPanel(h.props, model)
    const state = { ...model, selected: model.selected ?? thread.id }

    const view = {
      key: roomKey(target),
      target,
      workspace,
      members: roomMembers(workspace.threads, target, state.archives),
      state,
      queries,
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
      onScreenRoom(state) &&
        h.aside.children(
          h.h2.ref(RoomHeading).attr('tabindex', '-1').children('Checkout'),
          roomGlance(h, view),
          roomQuestions(h, view),
          roomMemberList(h, view),
        ),
    )
  },
})

const requests = workspaceRequests('SubmitThreadInput')

export const questionPanel = (
  submit: (
    request: SubmitThreadInput,
  ) => Effect.Effect<SubmitThreadInput['inputId'], WorkspaceError>,
) =>
  panel.pipe(
    Component.provide(WorkspaceClient.layer),
    Component.provide(
      Layer.mergeAll(
        workspaceHttp(requests).pipe(
          Layer.provide(requests.toLayer({ SubmitThreadInput: submit })),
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
