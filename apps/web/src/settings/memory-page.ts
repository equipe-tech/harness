import { ThreadId } from '@harness/contracts/ids'
import {
  MemoryNote,
  MemoryPolicy,
  MemoryScope,
  MemorySource,
  MemoryError,
  MemoryReceipt,
} from '@harness/contracts/memory'
import type {
  MemoryChange,
  MemoryView,
  MemoryEvidence,
  SourceQuery,
} from '@harness/contracts/memory'
import { Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { UiSchema } from 'effect/ui'

const SourceThread = Schema.Struct({ id: ThreadId, project: Schema.String, title: Schema.String })

export type SourceThread = typeof SourceThread.Type

export const MemoryPageProps = Schema.Struct({
  live: Schema.Boolean,
  threads: Schema.Array(SourceThread),
})

const EntryDraft = Schema.Struct({
  id: Schema.NullOr(Schema.NonEmptyString),
  kind: MemoryNote.fields.kind,
  topic: Schema.String,
  text: Schema.String,
  source: Schema.NullOr(MemorySource),
})

export type EntryDraft = typeof EntryDraft.Type

const Panel = UiSchema.TaggedEnum({
  Browsing: {},
  Editing: { draft: EntryDraft, cited: Schema.NullOr(MemorySource) },
  Access: { policy: MemoryPolicy },
  Removing: { id: Schema.NullOr(Schema.NonEmptyString) },
})

const Inspection = Schema.NullOr(Schema.NonEmptyString)

const Menu = Schema.NullOr(Schema.Literals(['Scope', 'History', 'Thread']))

export const MemoryPageModel = Schema.Struct({
  project: MemoryScope,
  menu: Menu,
  panel: Panel,
  inspected: Inspection,
  thread: Schema.NullOr(ThreadId),
  pages: Schema.Array(Schema.Natural),
  version: Schema.NullOr(Schema.String),
  revision: Schema.Natural,
  sending: Schema.NullOr(Schema.Natural),
  error: Schema.NullOr(MemoryError.fields.reason),
  saved: Schema.Boolean,
})

export type MemoryPageModel = typeof MemoryPageModel.Type

export const MemoryPageMessage = UiSchema.TaggedEnum({
  PickedScope: { project: MemoryScope },
  ChangedMenu: { menu: Menu },
  EditedPolicy: { policy: MemoryPolicy },
  StartedNote: { kind: MemoryNote.fields.kind },
  OpenedNote: { id: Schema.String },
  EditedTopic: { topic: Schema.String },
  EditedText: { text: Schema.String },
  PickedThread: { thread: Schema.NullOr(ThreadId) },
  PickedSource: { source: Schema.NullOr(MemorySource) },
  ClickedOlder: {},
  ClickedNewer: {},
  InspectedSource: { inspected: Inspection },
  RequestedRemoval: { id: Schema.NullOr(Schema.String) },
  CancelledEdit: {},
  RequestedSave: {},
  SavedChanges: { receipt: MemoryReceipt },
  FailedSave: { reason: MemoryError.fields.reason },
  RequestedRefresh: {},
  ReviewedChanges: {},
})

export type MemoryEvidenceResult = AsyncResult.AsyncResult<MemoryEvidence, MemoryError>

export const initialMemory = (project: MemoryScope): MemoryPageModel => ({
  project,
  menu: null,
  panel: Panel.Browsing(),
  inspected: null,
  thread: null,
  pages: [],
  version: null,
  revision: 0,
  sending: null,
  error: null,
  saved: false,
})

export const busy = (model: MemoryPageModel) => model.sending !== null
export const browsing = (model: MemoryPageModel) => model.panel._tag === 'Browsing' && !busy(model)

export const currentView = (
  model: MemoryPageModel,
  result: AsyncResult.AsyncResult<MemoryView, MemoryError>,
) =>
  AsyncResult.isSuccess(result) && result.value.project === model.project ? result.value : undefined

export const canEditMemory = (
  model: MemoryPageModel,
  result: AsyncResult.AsyncResult<MemoryView, MemoryError>,
  live: boolean,
) => (live && !busy(model) && !result.waiting ? currentView(model, result) : undefined)

const samePolicy = Schema.toEquivalence(MemoryPolicy)
const sameSource = Schema.toEquivalence(MemorySource)

export const sameCitation = Schema.toEquivalence(Schema.NullOr(MemorySource))

export const editPolicy = (model: MemoryPageModel, view: MemoryView, policy: MemoryPolicy) => {
  if (model.panel._tag !== 'Access' && model.panel._tag !== 'Browsing') {
    return model
  }

  if (!busy(model) && samePolicy(view.policy, policy)) {
    return initialMemory(model.project)
  }

  return {
    ...model,
    version: model.version ?? view.version,
    menu: null,
    panel: Panel.Access({ policy }),
    revision: model.revision + 1,
    inspected: null,
    error: null,
    saved: false,
  }
}

export const openNote = (view: MemoryView, draft: EntryDraft) => ({
  ...initialMemory(view.project),
  version: view.version,
  panel: Panel.Editing({ draft, cited: draft.source }),
  thread: draft.source?.thread ?? null,
})

export const editNote = (model: MemoryPageModel, fields: Partial<EntryDraft>): MemoryPageModel => {
  if (model.panel._tag !== 'Editing') {
    return model
  }

  return {
    ...model,
    panel: Panel.Editing({ ...model.panel, draft: { ...model.panel.draft, ...fields } }),
    revision: model.revision + 1,
    error: model.error === 'Changed' ? 'Changed' : null,
  }
}

export const reviewNote = (model: MemoryPageModel, view: MemoryView): MemoryPageModel => {
  const { panel } = model

  if (panel._tag !== 'Editing') {
    return model
  }

  const { draft, cited } = panel
  const saved = view.entries.find(({ id }) => id === draft.id)

  if (draft.id && !saved) {
    return model
  }

  const reviewed = { ...model, version: view.version, error: null }

  if (!saved || sameCitation(saved.source, cited)) {
    return reviewed
  }

  if (!sameCitation(draft.source, cited)) {
    return { ...reviewed, panel: Panel.Editing({ draft, cited: saved.source }) }
  }

  return {
    ...reviewed,
    panel: Panel.Editing({ draft: { ...draft, source: saved.source }, cited: saved.source }),
    thread: saved.source?.thread ?? null,
    pages: [],
  }
}

export const confirmRemoval = (view: MemoryView, id: string | null) => ({
  ...initialMemory(view.project),
  version: view.version,
  panel: Panel.Removing({ id }),
})

export const sourceQuery = (
  { project, panel, thread, inspected, pages }: MemoryPageModel,
  view: MemoryView | undefined,
): SourceQuery | undefined => {
  if (!project) {
    return undefined
  }

  const selected =
    panel._tag === 'Editing'
      ? panel.draft.source
      : view?.entries.find(({ id }) => id === inspected)?.source

  if (selected) {
    return { project, thread: selected.thread, sequence: selected.sequence }
  }

  if (panel._tag !== 'Editing' || !thread) {
    return undefined
  }

  const before = pages.at(-1)

  return { project, thread, ...(before && { before }) }
}

export const sourceIncluded = (result: MemoryEvidenceResult, source: MemorySource) =>
  !result.waiting &&
  AsyncResult.isSuccess(result) &&
  result.value.events.some((entry) => sameSource(entry.source, source))

const isNote = Schema.is(MemoryNote)

const saveChange = (
  { id, kind, topic, text, source }: EntryDraft,
  evidence: MemoryEvidenceResult,
): MemoryChange | undefined => {
  const note = { kind, topic: topic.trim(), text: text.trim(), source }

  if (
    !isNote(note) ||
    (!source && kind === 'Decision') ||
    (source && !sourceIncluded(evidence, source))
  ) {
    return undefined
  }

  return { _tag: 'Save', id, note }
}

export const memoryChange = (
  model: MemoryPageModel,
  view: MemoryView,
  evidence: MemoryEvidenceResult,
): MemoryChange | undefined => {
  const { panel } = model

  if (busy(model) || model.version !== view.version || model.error === 'Changed') {
    return undefined
  }

  switch (panel._tag) {
    case 'Browsing':
      return undefined
    case 'Access':
      return { _tag: 'Configure', policy: panel.policy }
    case 'Removing':
      return panel.id === null ? { _tag: 'Clear' } : { _tag: 'Forget', id: panel.id }
    case 'Editing':
      return saveChange(panel.draft, evidence)
  }
}

export const afterMemorySave = (
  model: MemoryPageModel,
  receipt: MemoryReceipt,
): MemoryPageModel => {
  if (!busy(model) || receipt.project !== model.project) {
    return model
  }

  const { panel } = model

  if (model.revision !== model.sending) {
    const settled = { ...model, version: receipt.version, sending: null }

    if (panel._tag === 'Editing' && receipt.savedId) {
      const saved = receipt.entries.find(({ id }) => id === receipt.savedId)

      return editNote(
        { ...settled, panel: Panel.Editing({ ...panel, cited: saved?.source ?? null }) },
        { id: receipt.savedId },
      )
    }

    if (panel._tag === 'Access' && !samePolicy(panel.policy, receipt.policy)) {
      return settled
    }
  }

  return { ...initialMemory(model.project), saved: true }
}
