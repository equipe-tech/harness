import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { AttachmentId, InputAttachment } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { Layer, Schema, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Subscription, UiSchema } from 'effect/ui'
import { Html, HtmlSubscription } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { GetThread } from './queries/GetThread.ts'
import { WatchWorkspace } from './queries/WatchWorkspace.ts'
import { SelectedFiles, uploadedImages } from './workspace/attachment-draft.ts'
import {
  CancelThreadRun,
  composer,
  SendThreadInput,
  UploadAttachments,
} from './workspace/components/Composer.ts'
import { conversation } from './workspace/components/Conversation.ts'
import { NewChat } from './workspace/components/NewChat.ts'
import { SidebarView, sidebar, sidebarTime } from './workspace/components/Sidebar.ts'
import { threadTitleBar } from './workspace/components/ThreadTitleBar.ts'
import { runNotice } from './workspace/run-notice.ts'
import { WorkspaceClient } from './workspace/services/WorkspaceClient.ts'
import {
  blankDraft,
  editedText,
  removedImage,
  ThreadDraft,
  updateDraft,
} from './workspace/thread-draft.ts'
import { workspaceNotice } from './workspace/workspace-notice.ts'

export const AppMessage = UiSchema.TaggedEnum({
  PickedThread: { id: ThreadId },
  StartedChat: {},
  CreatedThread: { id: ThreadId },
  SwitchedView: { view: SidebarView },
  UpdatedSidebarTime: { now: Schema.Number },
  ToggledProject: { project: Schema.String },
  ToggledSearch: {},
  ChangedSearch: { text: Schema.String },
  ToggledSidebar: {},
  ClosedSidebar: {},
  PressedEscape: {},
  EditedDraft: { id: ThreadId, text: Schema.String },
  PickedAttachments: { id: ThreadId, files: SelectedFiles },
  UploadedAttachments: { id: ThreadId, attachments: Schema.Array(InputAttachment) },
  FailedAttachments: { id: ThreadId, reason: WorkspaceError.fields.reason },
  RemovedAttachment: { id: ThreadId, attachmentId: AttachmentId },
  SubmittedDraft: { id: ThreadId, newInputId: InputId },
  AcceptedDraft: { id: ThreadId, inputId: InputId },
  RejectedDraft: { id: ThreadId, inputId: InputId, reason: WorkspaceError.fields.reason },
  RequestedStop: { id: ThreadId, runId: RunId },
  StoppedRun: { id: ThreadId, runId: RunId },
  FailedStop: { id: ThreadId, runId: RunId, reason: WorkspaceError.fields.reason },
})

const Stop = Schema.Struct({
  runId: Schema.NullOr(RunId),
  sending: Schema.Boolean,
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

const idleStop = { runId: null, sending: false, error: null }

export class RememberThread extends Command.Service<RememberThread>()('workspace/RememberThread', {
  args: { id: ThreadId },
  success: Schema.Void,
}) {}

const AppModel = Schema.Struct({
  view: SidebarView,
  sidebarNow: Schema.NullOr(Schema.Number),
  selected: Schema.NullOr(ThreadId),
  collapsed: Schema.Array(Schema.String),
  search: Schema.NullOr(Schema.String),
  panelOpen: Schema.Boolean,
  composing: Schema.Boolean,
  drafts: Schema.Record(Schema.String, ThreadDraft),
  stops: Schema.Record(Schema.String, Stop),
})

const selectedId = (
  workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError>,
  selected: ThreadId | null,
  initial: ThreadId | null,
) =>
  AsyncResult.isSuccess(workspace)
    ? (selected ??
      workspace.value.threads.find(({ id }) => id === initial)?.id ??
      workspace.value.threads[0]?.id)
    : undefined

const workspaceQueries = {
  workspace: { query: WatchWorkspace, args: () => ({}) },
  thread: {
    query: GetThread,
    dropPrevious: true as const,
    args: ({
      model,
      props,
      queries,
    }: {
      readonly model: typeof AppModel.Type
      readonly props: { readonly selected: ThreadId | null }
      readonly queries: { readonly workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError> }
    }) => {
      const id = selectedId(queries.workspace, model.selected, props.selected)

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
  init: () => ({
    view: 'Threads',
    sidebarNow: null,
    selected: null,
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
    UpdatedSidebarTime: ($, { now }) => $.evolve({ sidebarNow: now }),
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
      $.evolve({ drafts: (drafts) => updateDraft(drafts, id, (draft) => editedText(draft, text)) }),
    PickedAttachments: ($, { id, files }) => {
      const draft = $.model.drafts[id] ?? blankDraft

      if (draft.sending || draft.uploading) {
        return $.model
      }

      return $.evolve({
        drafts: (drafts) => ({ ...drafts, [id]: { ...draft, uploading: true, uploadError: null } }),
      }).run(
        UploadAttachments.make({ files }).pipe(
          Command.match({
            onSuccess: (attachments) => AppMessage.UploadedAttachments({ id, attachments }),
            onFailure: ({ reason }) => AppMessage.FailedAttachments({ id, reason }),
          }),
        ),
      )
    },
    UploadedAttachments: ($, { id, attachments }) =>
      $.evolve({
        drafts: (drafts) =>
          updateDraft(drafts, id, (draft) => ({ ...draft, ...uploadedImages(draft, attachments) })),
      }),
    FailedAttachments: ($, { id, reason }) =>
      $.evolve({
        drafts: (drafts) =>
          updateDraft(drafts, id, (draft) => ({ ...draft, uploading: false, uploadError: reason })),
      }),
    RemovedAttachment: ($, { id, attachmentId }) =>
      $.evolve({
        drafts: (drafts) => updateDraft(drafts, id, (draft) => removedImage(draft, attachmentId)),
      }),
    SubmittedDraft: ($, { id, newInputId }) => {
      const draft = $.model.drafts[id] ?? blankDraft
      const text = draft.text.trim()

      const thread = $.queries.thread
      const running = AsyncResult.isSuccess(thread) && thread.value.status === 'Running'

      if (text.length === 0 || draft.sending || draft.uploading || running) {
        return $.model
      }

      const inputId = draft.inputId ?? newInputId

      return $.evolve({
        drafts: (drafts) =>
          updateDraft(drafts, id, () => ({
            ...draft,
            inputId,
            sending: true,
            error: null,
            uploadError: null,
          })),
        stops: (stops) => ({ ...stops, [id]: idleStop }),
      }).run(
        SendThreadInput.make({
          id,
          inputId,
          text,
          ...(draft.attachments.length > 0 && {
            attachmentIds: draft.attachments.map((attachment) => attachment.id),
          }),
        }).pipe(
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
  subscriptions: ({ model, queries }) => [
    AsyncResult.isSuccess(queries.workspace) &&
      Subscription.make(
        'sidebar-clock',
        Stream.map(sidebarTime, (now) => AppMessage.UpdatedSidebarTime({ now })),
      ),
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
    const currentId = selectedId(workspace, model.selected, h.props.selected) ?? null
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

const sheetHeader = (
  h: H,
  state: typeof AppModel.Type,
  bar: Parameters<typeof threadTitleBar>[1],
) =>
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
    ...threadTitleBar(h, bar),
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

const openThread = (thread: ThreadResult, selected: ThreadId | null) =>
  AsyncResult.isSuccess(thread) && thread.value.id === selected ? thread.value : undefined

const threadView = (
  h: H,
  workspace: WorkspaceResult,
  thread: ThreadResult,
  state: typeof AppModel.Type,
) => {
  const data = openThread(thread, state.selected)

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

  if (isComposing(workspace, state.composing, state.selected)) {
    return h.main
      .class('sheet sheet-home')
      .children(
        sheetHeader(h, state, { title: 'New chat', summary: undefined, detail: undefined }),
        newChat(h, summary?.project ?? null),
      )
  }

  const detail = openThread(thread, state.selected)

  return h.main.class('sheet').children(
    sheetHeader(h, state, {
      title: summary?.title ?? detail?.title ?? 'Harness',
      summary,
      detail,
    }),
    threadView(h, workspace, thread, state),
  )
}

const renderDraft = (
  workspace: AsyncResult.AsyncResult<Workspace, WorkspaceError>,
  thread: ThreadDetail,
  draft: ThreadDraft,
  stop: typeof Stop.Type,
) => {
  if (!AsyncResult.isSuccess(workspace) || workspace.value.preview) {
    return undefined
  }

  const locked = draft.sending || draft.uploading || thread.status === 'Running'
  const { id, runId } = thread

  return {
    text: draft.text,
    locked,
    sending: draft.sending,
    running: thread.status === 'Running',
    stopping: stop.sending && stop.runId === thread.runId,
    notice: runNotice(thread, draft, stop),
    edit: (text: string) => AppMessage.EditedDraft({ id: thread.id, text }),
    submit: () =>
      AppMessage.SubmittedDraft({ id: thread.id, newInputId: InputId.make(crypto.randomUUID()) }),
    stop: runId === undefined ? undefined : () => AppMessage.RequestedStop({ id, runId }),
    attachments: {
      attachments: draft.attachments,
      uploading: draft.uploading,
      locked,
      canAttach: thread.imageInput === true && thread.status !== 'Waiting',
      pick: (files: ReadonlyArray<File>) => AppMessage.PickedAttachments({ id: thread.id, files }),
      remove: (attachmentId: AttachmentId) =>
        AppMessage.RemovedAttachment({ id: thread.id, attachmentId }),
    },
  }
}

export const App = AppNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      WatchWorkspace.layer,
      GetThread.layer,
      SendThreadInput.layer,
      CancelThreadRun.layer,
      UploadAttachments.layer,
    ).pipe(Layer.provideMerge(WorkspaceClient.layer)),
  ),
)
