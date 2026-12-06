import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { SubmitThreadInput, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html, HtmlSubscription } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { GetThread } from './queries/GetThread.ts'
import { GetWorkspace } from './queries/GetWorkspace.ts'
import { composer } from './workspace/components/Composer.ts'
import { conversation } from './workspace/components/Conversation.ts'
import { NewChat } from './workspace/components/NewChat.ts'
import { SidebarView, sidebar } from './workspace/components/Sidebar.ts'
import { runNotice } from './workspace/run-notice.ts'
import {
  ThreadWatch,
  WorkspaceClient,
  workspaceFailure,
} from './workspace/services/WorkspaceClient.ts'

export const AppMessage = UiSchema.TaggedEnum({
  PickedThread: { id: ThreadId },
  StartedChat: {},
  CreatedThread: { id: ThreadId },
  SwitchedView: { view: SidebarView },
  ToggledProject: { project: Schema.String },
  ToggledSearch: {},
  ChangedSearch: { text: Schema.String },
  ToggledSidebar: {},
  ClosedSidebar: {},
  PressedEscape: {},
  EditedDraft: { id: ThreadId, text: Schema.String },
  SubmittedDraft: { id: ThreadId, newInputId: InputId },
  AcceptedDraft: { id: ThreadId, inputId: InputId },
  RejectedDraft: { id: ThreadId, inputId: InputId, reason: WorkspaceError.fields.reason },
  RequestedStop: { id: ThreadId, runId: RunId },
  StoppedRun: { id: ThreadId, runId: RunId },
  FailedStop: { id: ThreadId, runId: RunId, reason: WorkspaceError.fields.reason },
})

const Draft = Schema.Struct({
  text: Schema.String,
  inputId: Schema.NullOr(InputId),
  sending: Schema.Boolean,
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

const blankDraft = { text: '', inputId: null, sending: false, error: null }

const Stop = Schema.Struct({
  runId: Schema.NullOr(RunId),
  sending: Schema.Boolean,
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

const idleStop = { runId: null, sending: false, error: null }

export class SendThreadInput extends Command.Service<SendThreadInput>()(
  'workspace/SendThreadInput',
  {
    args: SubmitThreadInput.fields,
    success: InputId,
    error: WorkspaceError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.SubmitThreadInput(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

export class CancelThreadRun extends Command.Service<CancelThreadRun>()(
  'workspace/CancelThreadRun',
  { args: { id: ThreadId, runId: RunId }, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) => client.CancelThreadRun(request).pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

const RememberThread = Command.make(
  'workspace/RememberThread',
  { args: { id: ThreadId } },
  ({ id }) =>
    Effect.sync(() => {
      const url = new URL(location.href)

      url.searchParams.set('thread', id)

      history.replaceState(null, '', url)
    }),
)

const AppModel = Schema.Struct({
  view: SidebarView,
  selected: Schema.NullOr(ThreadId),
  collapsed: Schema.Array(Schema.String),
  search: Schema.NullOr(Schema.String),
  panelOpen: Schema.Boolean,
  composing: Schema.Boolean,
  drafts: Schema.Record(Schema.String, Draft),
  stops: Schema.Record(Schema.String, Stop),
})

const selectedId = (
  workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError>,
  selected: ThreadId | null,
) =>
  AsyncResult.isSuccess(workspace)
    ? (workspace.value.threads.find(({ id }) => id === selected)?.id ??
      workspace.value.threads[0]?.id)
    : undefined

const workspaceQueries = {
  workspace: { query: GetWorkspace, args: () => ({}) },
  thread: {
    query: GetThread,
    dropPrevious: true as const,
    args: ({
      model,
      queries,
    }: {
      readonly model: typeof AppModel.Type
      readonly queries: { readonly workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError> }
    }) => {
      const id = selectedId(queries.workspace, model.selected)

      return id !== undefined &&
        AsyncResult.isSuccess(queries.workspace) &&
        !isComposing(queries.workspace, model.composing, id)
        ? { id, preview: queries.workspace.value.preview }
        : undefined
    },
  },
}

const liveSidebar = (
  workspace: Workspace,
  thread: AsyncResult.AsyncResult<ThreadDetail, WorkspaceError>,
  selected: ThreadId | null,
): Workspace => {
  if (!AsyncResult.isSuccess(thread) || thread.value.id !== selected) {
    return workspace
  }

  const { id, status, lastActivityAt } = thread.value

  return {
    ...workspace,
    threads: workspace.threads.map((entry) =>
      entry.id === id ? { ...entry, status, lastActivityAt } : entry,
    ),
  }
}

export const AppNoDeps = Html.component({
  name: 'App',
  props: Schema.Struct({ selected: Schema.NullOr(ThreadId) }),
  model: AppModel,
  message: AppMessage,
  queries: workspaceQueries,
}).make({
  init: ({ props }) => ({
    view: 'Threads',
    selected: props.selected,
    collapsed: [],
    search: null,
    panelOpen: false,
    composing: false,
    drafts: {},
    stops: {},
  }),
  update: {
    PickedThread: ($, { id }) =>
      $.evolve({ selected: id, panelOpen: false, composing: false }).run(
        RememberThread.make({ id }).pipe(Command.asNoop),
      ),
    StartedChat: ($) => $.evolve({ composing: true, panelOpen: false, search: null }),
    CreatedThread: ($, { id }) =>
      $.evolve({ selected: id, composing: false }).run(
        RememberThread.make({ id }).pipe(Command.asNoop),
      ),
    SwitchedView: ($, { view }) => $.evolve({ view, search: null }),
    ToggledProject: ($, { project }) =>
      $.evolve({
        collapsed: (current) =>
          current.includes(project)
            ? current.filter((item) => item !== project)
            : [...current, project],
      }),
    ToggledSearch: ($) =>
      $.evolve({ search: (value) => (value === null ? '' : null), panelOpen: true }),
    ChangedSearch: ($, { text }) => $.evolve({ search: text }),
    ToggledSidebar: ($) => $.evolve({ panelOpen: (value) => !value }),
    ClosedSidebar: ($) => $.evolve({ panelOpen: false }),
    PressedEscape: ($) => $.evolve({ search: null, panelOpen: false }),
    EditedDraft: ($, { id, text }) =>
      $.evolve({
        drafts: (drafts) => {
          const draft = drafts[id] ?? blankDraft
          const inputId = draft.text.trim() === text.trim() ? draft.inputId : null

          return { ...drafts, [id]: { ...blankDraft, text, inputId } }
        },
      }),
    SubmittedDraft: ($, { id, newInputId }) => {
      const draft = $.model.drafts[id] ?? blankDraft
      const text = draft.text.trim()

      const thread = $.queries.thread
      const running = AsyncResult.isSuccess(thread) && thread.value.status === 'Running'

      if (text.length === 0 || draft.sending || running) {
        return $.model
      }

      const inputId = draft.inputId ?? newInputId

      return $.evolve({
        drafts: (drafts) => ({
          ...drafts,
          [id]: { ...draft, inputId, sending: true, error: null },
        }),
        stops: (stops) => ({ ...stops, [id]: idleStop }),
      }).run(
        SendThreadInput.make({ id, inputId, text }).pipe(
          Command.match({
            onSuccess: () => AppMessage.AcceptedDraft({ id, inputId }),
            onFailure: ({ reason }) => AppMessage.RejectedDraft({ id, inputId, reason }),
          }),
        ),
      )
    },
    AcceptedDraft: ($, { id, inputId }) =>
      $.evolve({
        drafts: (drafts) =>
          drafts[id]?.inputId === inputId ? { ...drafts, [id]: blankDraft } : drafts,
      }),
    RejectedDraft: ($, { id, inputId, reason }) =>
      $.evolve({
        drafts: (drafts) => {
          const draft = drafts[id]

          return draft?.inputId === inputId
            ? { ...drafts, [id]: { ...draft, sending: false, error: reason } }
            : drafts
        },
      }),
    RequestedStop: ($, { id, runId }) =>
      $.model.stops[id]?.sending === true
        ? $.model
        : $.evolve({
            drafts: (drafts) => {
              const draft = drafts[id]

              return draft === undefined ? drafts : { ...drafts, [id]: { ...draft, error: null } }
            },
            stops: (stops) => ({ ...stops, [id]: { runId, sending: true, error: null } }),
          }).run(
            CancelThreadRun.make({ id, runId }).pipe(
              Command.match({
                onSuccess: () => AppMessage.StoppedRun({ id, runId }),
                onFailure: ({ reason }) => AppMessage.FailedStop({ id, runId, reason }),
              }),
            ),
          ),
    StoppedRun: ($, { id, runId }) =>
      $.evolve({
        stops: (stops) => (stops[id]?.runId === runId ? { ...stops, [id]: idleStop } : stops),
      }),
    FailedStop: ($, { id, runId, reason }) =>
      $.evolve({
        stops: (stops) =>
          stops[id]?.runId === runId
            ? { ...stops, [id]: { runId, sending: false, error: reason } }
            : stops,
      }),
  },
  subscriptions: ({ model }) => [
    HtmlSubscription.shortcuts([
      { key: 'k', mod: true, whileTyping: true, message: AppMessage.ToggledSearch() },
      { key: 'n', mod: true, whileTyping: true, message: AppMessage.StartedChat() },
      ...(model.search !== null || model.panelOpen
        ? [{ key: 'Escape', whileTyping: true, message: AppMessage.PressedEscape() }]
        : []),
    ]),
  ],
  view: (h, model) => {
    const { workspace, thread } = h.queries
    const currentId = selectedId(workspace, model.selected) ?? null
    const state = { ...model, selected: currentId }

    return h.div.class('shell').children(
      AsyncResult.isSuccess(workspace) &&
        sidebar(
          h,
          liveSidebar(workspace.value, thread, currentId),
          isComposing(workspace, state.composing, state.selected)
            ? { ...state, selected: null }
            : state,
          {
            pickedThread: (id) => AppMessage.PickedThread({ id }),
            switchedView: (view) => AppMessage.SwitchedView({ view }),
            toggledProject: (project) => AppMessage.ToggledProject({ project }),
            changedSearch: (text) => AppMessage.ChangedSearch({ text }),
            toggledSearch: AppMessage.ToggledSearch(),
            closedSidebar: AppMessage.ClosedSidebar(),
            startedChat: !workspace.value.preview && AppMessage.StartedChat(),
          },
        ),
      model.panelOpen &&
        h.button
          .class('sidebar-scrim')
          .attrs({ type: 'button', tabindex: '-1', 'aria-label': 'Dismiss sidebar' })
          .on('click', AppMessage.ClosedSidebar()),
      sheet(h, workspace, thread, state),
    )
  },
})

type H = Html.H<typeof AppMessage.Type>

type WorkspaceResult = AsyncResult.AsyncResult<Workspace, WorkspaceError>

type ThreadResult = AsyncResult.AsyncResult<ThreadDetail, WorkspaceError>

const isComposing = (workspace: WorkspaceResult, composing: boolean, selected: ThreadId | null) =>
  AsyncResult.isSuccess(workspace) && !workspace.value.preview && (composing || selected === null)

const sheetHeader = (h: H, state: typeof AppModel.Type, title: string) =>
  h.header.class('sheet-header').children(
    h.button
      .class('toggle-sidebar')
      .attrs({
        type: 'button',
        'aria-label': 'Toggle workspace sidebar',
        'aria-controls': 'workspace-sidebar',
        'aria-expanded': `${state.panelOpen}`,
      })
      .on('click', AppMessage.ToggledSidebar())
      .children(icon(h, 'panel')),
    h.h1.class('truncate').children(title),
  )

const newChat = (h: H, project: string | null) =>
  NewChat(h, {
    props: { project, live: true },
    onEmit: { Created: ({ id }) => AppMessage.CreatedThread({ id }) },
    fallback: () =>
      h.div
        .class('workspace-notice')
        .attr('role', 'alert')
        .children('Could not open a new chat. Refresh to try again.'),
  })

const threadView = (
  h: H,
  workspace: WorkspaceResult,
  thread: ThreadResult,
  state: typeof AppModel.Type,
) => {
  const data =
    AsyncResult.isSuccess(thread) && thread.value.id === state.selected ? thread.value : undefined

  if (data) {
    return [
      conversation(h, data, AsyncResult.isSuccess(workspace) && !workspace.value.preview),
      composer(
        h,
        data,
        renderDraft(
          workspace,
          data,
          state.drafts[data.id] ?? blankDraft,
          state.stops[data.id] ?? idleStop,
        ),
      ),
    ]
  }

  const failed = AsyncResult.isFailure(thread) || AsyncResult.isFailure(workspace)

  return h.div
    .class('workspace-notice')
    .attr('role', failed ? 'alert' : 'status')
    .children(workspaceNotice(workspace, thread, state.selected))
}

const sheet = (
  h: H,
  workspace: WorkspaceResult,
  thread: ThreadResult,
  state: typeof AppModel.Type,
) => {
  const summary = AsyncResult.isSuccess(workspace)
    ? workspace.value.threads.find(({ id }) => id === state.selected)
    : undefined

  const composing = isComposing(workspace, state.composing, state.selected)

  return h.main
    .class('sheet')
    .children(
      sheetHeader(h, state, composing ? 'New chat' : (summary?.title ?? 'Harness')),
      composing ? newChat(h, summary?.project ?? null) : threadView(h, workspace, thread, state),
    )
}

const stopRun = ({ id, runId }: ThreadDetail) =>
  runId === undefined ? undefined : () => AppMessage.RequestedStop({ id, runId })

const renderDraft = (
  workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError>,
  thread: ThreadDetail,
  draft: typeof Draft.Type,
  stop: typeof Stop.Type,
) => {
  if (!AsyncResult.isSuccess(workspace) || workspace.value.preview) {
    return undefined
  }

  return {
    text: draft.text,
    locked: draft.sending || thread.status === 'Running',
    sending: draft.sending,
    running: thread.status === 'Running',
    stopping: stop.sending && stop.runId === thread.runId,
    notice: runNotice(thread, draft.error, stop),
    edit: (text: string) => AppMessage.EditedDraft({ id: thread.id, text }),
    submit: () =>
      AppMessage.SubmittedDraft({ id: thread.id, newInputId: InputId.make(crypto.randomUUID()) }),
    stop: stopRun(thread),
  }
}

const workspaceNotice = (
  workspace: AsyncResult.AsyncResult<unknown, unknown>,
  thread: AsyncResult.AsyncResult<unknown, unknown>,
  id: ThreadId | null,
) => {
  if (AsyncResult.isFailure(workspace)) {
    return 'Could not load the workspace. Refresh to try again.'
  }

  if (AsyncResult.isInitial(workspace)) {
    return 'Loading workspace…'
  }

  if (id === null) {
    return 'No threads yet.'
  }

  if (AsyncResult.isFailure(thread)) {
    return 'Could not load the thread. Refresh to try again.'
  }

  return 'Loading thread…'
}

export const App = AppNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      GetWorkspace.layer,
      GetThread.layer.pipe(Layer.provide(ThreadWatch.layer)),
      SendThreadInput.layer,
      CancelThreadRun.layer,
    ).pipe(Layer.provideMerge(WorkspaceClient.layer)),
  ),
)
