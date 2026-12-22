import { MemoryError, MemoryReceipt, MemoryUpdate } from '@harness/contracts/memory'
import { Effect, Layer } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { GetMemory, memoryFailure } from '../../queries/GetMemory.ts'
import { GetMemoryEvidence } from '../../queries/GetMemoryEvidence.ts'
import { ListProjects } from '../../queries/ListProjects.ts'
import { WorkspaceClient } from '../../workspace/services/WorkspaceClient.ts'
import {
  afterMemorySave,
  browsing,
  busy,
  canEditMemory,
  confirmRemoval,
  currentView,
  editNote,
  editPolicy,
  initialMemory,
  memoryChange,
  MemoryPageMessage as Message,
  MemoryPageModel,
  MemoryPageProps,
  openNote,
  sourceIncluded,
  sourceQuery,
} from '../memory-page.ts'
import { memoryAccess, memoryScopeRow } from './MemoryAccess.ts'
import { editControls, memoryNotes, unsavedNote } from './MemoryNotes.ts'

export class UpdateMemory extends Command.Service<UpdateMemory>()('settings/UpdateMemory', {
  args: MemoryUpdate.fields,
  success: MemoryReceipt,
  error: MemoryError,
  invalidates: ({ project }) => [GetMemory.entry({ project })],
  writes: ({ savedId: _savedId, ...view }, { project }) => [GetMemory.set({ project }, view)],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (args) => client.UpdateMemory(args).pipe(Effect.mapError(memoryFailure))
    }),
  )
}

export const RefreshMemory = Command.make('settings/RefreshMemory', { args: {} }, () =>
  Effect.all([
    GetMemory.invalidate(),
    GetMemoryEvidence.invalidate(),
    ListProjects.invalidate(),
  ]).pipe(Effect.as(Component.noop)),
)

const viewStatus = (
  h: Html.H<typeof Message.Type>,
  loaded: boolean,
  failed: boolean,
  waiting: boolean,
  model: MemoryPageModel,
) => {
  if (failed) {
    return h.div.class('settings-row-control').children(
      h.p
        .class('settings-row-error')
        .attr('role', 'alert')
        .children('Could not load memory. Refresh to try again.'),
      !browsing(model) &&
        h.button
          .class(buttonClass({ variant: 'secondary', size: 'xs' }))
          .attr('type', 'button')
          .disabled(busy(model))
          .on('click', Message.CancelledEdit())
          .children('Cancel'),
    )
  }

  return (
    (waiting || !loaded) &&
    h.p
      .class('settings-row-detail')
      .attr('role', 'status')
      .children(loaded ? 'Refreshing memory…' : 'Loading memory…')
  )
}

const activeSource = (model: MemoryPageModel, props: typeof MemoryPageProps.Type) => {
  const query = sourceQuery(model)

  return query &&
    props.threads.some(({ project, id }) => project === query.project && id === query.thread)
    ? query
    : undefined
}

export const MemoryPageNoDeps = Html.component({
  name: 'MemoryPage',
  props: MemoryPageProps,
  model: MemoryPageModel,
  message: Message,
  restore: false,
  queries: {
    projects: { query: ListProjects, args: () => ({}) },
    memory: {
      query: GetMemory,
      args: ({ model }) => ({ project: model.project }),
      dropPrevious: true,
      restore: false,
    },
    evidence: {
      query: GetMemoryEvidence,
      args: ({ model, props }) => activeSource(model, props),
      dropPrevious: true,
      restore: false,
    },
  },
}).make({
  init: () => initialMemory(null),
  update: {
    ChangedMenu: ($, { menu }) => $.evolve({ menu }),
    PickedScope: ($, { project }) => {
      const { projects } = $.queries

      if (!browsing($.model) || projects.waiting) {
        return $.model
      }

      if (
        project !== null &&
        !(AsyncResult.isSuccess(projects) && projects.value.some(({ path }) => path === project))
      ) {
        return $.model
      }

      return initialMemory(project)
    },
    EditedPolicy: ($, { policy }) => {
      const view = currentView($.model, $.queries.memory)

      return view && $.props.live && !$.queries.memory.waiting
        ? editPolicy($.model, view, policy)
        : $.model
    },
    StartedNote: ($, { kind }) => {
      const view = canEditMemory($.model, $.queries.memory, $.props.live)

      if (!view || !browsing($.model) || (kind === 'Decision' && !view.project)) {
        return $.model
      }

      return openNote(view, { kind, id: null, topic: '', text: '', source: null })
    },
    OpenedNote: ($, { id }) => {
      const view = canEditMemory($.model, $.queries.memory, $.props.live)
      const entry = view?.entries.find((note) => note.id === id)

      if (!view || !entry || !browsing($.model)) {
        return $.model
      }

      const { kind, topic, text, source } = entry

      return openNote(view, { id, kind, topic, text, source })
    },
    EditedTopic: ($, { topic }) => editNote($.model, { topic }),
    EditedText: ($, { text }) => editNote($.model, { text }),
    PickedThread: ($, { thread }) => {
      if ($.model.panel._tag !== 'Editing' || $.model.thread === thread) {
        return $.evolve({ menu: null })
      }

      return { ...editNote($.model, { source: null }), thread, pages: [], menu: null }
    },
    PickedSource: ($, { source }) => {
      if (
        source &&
        (source.thread !== $.model.thread || !sourceIncluded($.queries.evidence, source))
      ) {
        return $.model
      }

      return editNote($.model, { source })
    },
    ClickedOlder: ($) => {
      const { evidence } = $.queries
      const before = !evidence.waiting && AsyncResult.isSuccess(evidence) && evidence.value.before

      return before ? $.evolve({ pages: [...$.model.pages, before] }) : $.model
    },
    ClickedNewer: ($) => $.evolve({ pages: $.model.pages.slice(0, -1) }),
    InspectedSource: ($, { inspected }) => (browsing($.model) ? $.evolve({ inspected }) : $.model),
    RequestedRemoval: ($, { id }) => {
      const view = canEditMemory($.model, $.queries.memory, $.props.live)

      return view && browsing($.model) ? confirmRemoval(view, id) : $.model
    },
    CancelledEdit: ($) => (busy($.model) ? $.model : initialMemory($.model.project)),
    RequestedSave: ($) => {
      const view = canEditMemory($.model, $.queries.memory, $.props.live)
      const change = view && memoryChange($.model, view, $.queries.evidence)

      if (!view || !change) {
        return $.model
      }

      return $.evolve({ sending: $.model.revision, error: null }).run(
        UpdateMemory.make({ project: view.project, version: view.version, change }).pipe(
          Command.match({
            onSuccess: (receipt) => Message.SavedChanges({ receipt }),
            onFailure: ({ reason }) => Message.FailedSave({ reason }),
          }),
        ),
      )
    },
    SavedChanges: ($, { receipt }) => afterMemorySave($.model, receipt),
    FailedSave: ($, { reason }) => {
      const failed = $.evolve({ sending: null, error: reason })

      return reason === 'Changed' || reason === 'MissingSource'
        ? failed.run(RefreshMemory.make({}))
        : failed
    },
    RequestedRefresh: ($) =>
      busy($.model) || $.queries.memory.waiting ? $.model : $.run(RefreshMemory.make({})),
    ReviewedChanges: ($) => {
      const view = canEditMemory($.model, $.queries.memory, $.props.live)
      const { panel } = $.model

      if (
        !view ||
        panel._tag !== 'Editing' ||
        (panel.draft.id && !view.entries.some((entry) => entry.id === panel.draft.id))
      ) {
        return $.model
      }

      return $.evolve({ version: view.version, error: null })
    },
  },
  view: (h, model) => {
    const { memory, projects, evidence } = h.queries
    const { live, threads } = h.props
    const view = currentView(model, memory)
    const screen = view && { model, view, writable: live && !memory.waiting, evidence, threads }

    return h.div.class('settings-page memory-page').children(
      h.div.class('settings-section-header').children(
        h.h1.class('settings-title').children('Memory'),
        h.div.class('settings-row-control').children(
          h.span
            .class('settings-row-detail')
            .attr('role', 'status')
            .children(!live ? 'Read-only' : model.saved ? 'Saved' : ''),
          h.button
            .class(buttonClass({ variant: 'ghost', size: 'xs' }))
            .attrs({ type: 'button', 'aria-label': 'Refresh memory' })
            .disabled(memory.waiting || busy(model))
            .on('click', Message.RequestedRefresh())
            .children(icon(h, 'retry'), 'Refresh'),
        ),
      ),
      h.section
        .class('settings-section')
        .attr('aria-label', 'Memory access')
        .children(
          h.div
            .class('settings-rows')
            .children(
              memoryScopeRow(h, model, projects),
              screen && memoryAccess(h, model, screen.view, screen.writable),
            ),
          screen && model.panel._tag === 'Access' && editControls(h, screen, 'Save access'),
          viewStatus(h, view !== undefined, AsyncResult.isFailure(memory), memory.waiting, model),
        ),
      screen ? memoryNotes(h, screen) : unsavedNote(h, model),
    )
  },
})

export const MemoryPage = MemoryPageNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(
      ListProjects.layer,
      GetMemory.layer,
      GetMemoryEvidence.layer,
      UpdateMemory.layer,
    ).pipe(Layer.provide(WorkspaceClient.layer)),
  ),
)
