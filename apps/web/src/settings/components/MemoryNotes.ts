import { memoryEntryLimit, memoryTextLimit, memoryTopicLimit } from '@harness/contracts/memory'
import type { MemoryEntry, MemoryError, MemoryView } from '@harness/contracts/memory'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { inputClass } from '#components/Input'

import {
  browsing,
  busy,
  memoryChange,
  MemoryPageMessage as Message,
  sameCitation,
} from '../memory-page.ts'
import type {
  EntryDraft,
  MemoryPageModel,
  MemoryEvidenceResult,
  SourceThread,
} from '../memory-page.ts'
import { sourceDetail, sourceField } from './MemorySources.ts'

type H = Html.H<typeof Message.Type>

type Screen = {
  readonly model: MemoryPageModel
  readonly view: MemoryView
  readonly writable: boolean
  readonly evidence: MemoryEvidenceResult
  readonly threads: ReadonlyArray<SourceThread>
}

const errors: Record<MemoryError['reason'], string> = {
  Unavailable: 'Could not save changes. Refresh and try again.',
  Invalid: 'Check the details and try again.',
  Changed: 'Memory changed elsewhere. Refresh to review it.',
  Duplicate: 'This topic is already saved. Edit it or choose another topic.',
  Limit: `You can save up to ${memoryEntryLimit} notes here. Forget one to make room.`,
  MissingSource: 'Choose an available source and try again.',
}

const citationName = ({ source }: MemoryEntry, threads: ReadonlyArray<SourceThread>) =>
  source
    ? `${threads.find(({ id }) => id === source.thread)?.title ?? 'Unavailable thread'} · #${source.sequence}`
    : 'None'

const conflict = (h: H, { model, view, writable, threads }: Screen) => {
  const draft = model.panel._tag === 'Editing' ? model.panel.draft : undefined
  const previous = view.entries.find(({ id }) => id === draft?.id)
  const review = draft && (!draft.id || previous)

  return h.div.class('memory-conflict').children(
    h.p
      .class('settings-row-error')
      .attr('role', 'alert')
      .children(
        review
          ? 'Memory changed elsewhere. Review the latest version before saving.'
          : 'Memory changed elsewhere. Cancel and start again.',
      ),
    previous &&
      h.p.class('settings-row-title memory-wrap').children(previous.topic, ' · ', previous.text),
    previous &&
      draft &&
      !sameCitation(previous.source, draft.source) &&
      h.p
        .class('settings-row-detail memory-wrap')
        .children('Saved source: ', citationName(previous, threads)),
    review &&
      h.button
        .class(buttonClass({ variant: 'secondary', size: 'xs' }))
        .attr('type', 'button')
        .disabled(!writable)
        .on('click', Message.ReviewedChanges())
        .children('Keep my draft'),
  )
}

export const editControls = (h: H, screen: Screen, label: string) => {
  const { model, view, evidence, writable } = screen
  const changed = model.version !== view.version
  const destructive = model.panel._tag === 'Removing'

  return h.div.class('memory-save').children(
    changed
      ? conflict(h, screen)
      : model.error &&
          h.span.class('settings-row-error').attr('role', 'alert').children(errors[model.error]),
    h.div.class('settings-row-control').children(
      h.button
        .class(buttonClass({ variant: 'ghost', size: 'xs' }))
        .attr('type', 'button')
        .disabled(busy(model))
        .on('click', Message.CancelledEdit())
        .children('Cancel'),
      h.button
        .class(buttonClass({ variant: destructive ? 'destructive' : 'primary', size: 'xs' }))
        .attr('type', 'button')
        .disabled(!writable || !memoryChange(model, view, evidence))
        .on('click', Message.RequestedSave())
        .children(busy(model) ? 'Saving…' : label),
    ),
  )
}

const noteFields = (h: H, draft: EntryDraft) => [
  h.label.class('settings-row-title').attr('for', 'memory-topic').children('Topic'),
  h.input
    .class(inputClass({}))
    .attrs({ id: 'memory-topic', maxlength: String(memoryTopicLimit), autocomplete: 'off' })
    .value(draft.topic)
    .on('input', ({ value }) => Message.EditedTopic({ topic: value })),
  h.label.class('settings-row-title').attr('for', 'memory-body').children(draft.kind),
  h.textarea
    .class(inputClass({}))
    .attrs({ id: 'memory-body', maxlength: String(memoryTextLimit) })
    .value(draft.text)
    .on('input', ({ value }) => Message.EditedText({ text: value })),
]

const editorTitle = ({ id }: EntryDraft) => (id ? 'Edit note' : 'New note')

export const unsavedNote = (h: H, { panel }: MemoryPageModel) =>
  panel._tag === 'Editing' &&
  h.section
    .class('settings-section')
    .attr('aria-label', editorTitle(panel.draft))
    .children(
      h.div
        .class('settings-rows')
        .children(h.div.class('settings-row memory-editor').children(noteFields(h, panel.draft))),
    )

const noteEditor = (h: H, screen: Screen, draft: EntryDraft) =>
  h.div
    .class('settings-rows')
    .children(
      h.div
        .class('settings-row memory-editor')
        .children(
          noteFields(h, draft),
          screen.view.project !== null &&
            sourceField(h, screen.model, draft, screen.evidence, screen.threads),
          editControls(h, screen, 'Save note'),
        ),
    )

const removal = (h: H, screen: Screen, id: string | null) => {
  const entry = screen.view.entries.find((note) => note.id === id)
  const reset = id === null && screen.view.entries.length === 0

  const title = id
    ? `Forget “${entry?.topic ?? 'this note'}”?`
    : reset
      ? 'Reset thread and worker access?'
      : 'Clear all saved notes?'

  const warning =
    id === null && screen.view.project
      ? 'Only threads you link will be accessible. Worker access will turn off. Threads are kept.'
      : 'The original thread history is kept.'

  return h.div
    .class('settings-rows')
    .children(
      h.div
        .class('settings-row memory-note')
        .children(
          h.div
            .class('settings-row-text')
            .children(
              h.span.class('settings-row-title settings-strong memory-wrap').children(title),
              h.span.class('settings-row-detail').children(warning),
            ),
          editControls(h, screen, id ? 'Forget note' : reset ? 'Reset access' : 'Clear notes'),
        ),
    )
}

const sourceAction = (
  h: H,
  { id, source }: MemoryEntry,
  model: MemoryPageModel,
  expanded: boolean,
) =>
  source &&
  h.button
    .class(buttonClass({ variant: 'ghost', size: 'xs' }))
    .attrs({ type: 'button', 'aria-expanded': `${expanded}` })
    .disabled(!browsing(model))
    .on('click', Message.InspectedSource({ inspected: expanded ? null : { id, source } }))
    .children(expanded ? 'Hide source' : 'Source')

const sourceAvailable = (
  { source, available }: MemoryEntry,
  threads: ReadonlyArray<SourceThread>,
) => available && (!source || threads.some((thread) => thread.id === source.thread))

const entryRow = (h: H, screen: Screen, entry: MemoryEntry) => {
  const { model, writable, evidence, threads } = screen
  const { id, source } = entry
  const expanded = model.inspected?.id === id && sameCitation(model.inspected.source, source)

  const available = sourceAvailable(entry, threads)

  const disabled = !writable || !browsing(model)

  return h.li
    .key(id)
    .class('settings-row memory-note')
    .children(
      h.div
        .class('settings-row-text')
        .children(
          h.span
            .class('settings-row-detail')
            .children(entry.kind, !available && ' · Source unavailable'),
          h.span.class('settings-row-title settings-strong memory-wrap').children(entry.topic),
          h.p.class('settings-row-title memory-wrap').children(entry.text),
        ),
      h.div.class('settings-row-control').children(
        available && sourceAction(h, entry, model, expanded),
        h.button
          .class(buttonClass({ variant: 'secondary', size: 'xs' }))
          .attrs({ type: 'button', 'aria-label': `Edit ${entry.topic}` })
          .disabled(disabled)
          .on('click', Message.OpenedNote({ id }))
          .children('Edit'),
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs' }))
          .attrs({ type: 'button', 'aria-label': `Forget ${entry.topic}` })
          .disabled(disabled)
          .on('click', Message.RequestedRemoval({ id }))
          .children('Forget'),
      ),
      expanded && source && available && sourceDetail(h, source, evidence, threads),
    )
}

const noteList = (h: H, screen: Screen) => {
  const { view, model, writable } = screen
  const disabled = !writable || !browsing(model)

  const clearable =
    view.entries.length > 0 || view.policy.history !== 'Private' || view.policy.workers

  return [
    view.entries.length
      ? h.ul
          .class('settings-rows')
          .children(view.entries.map((entry) => entryRow(h, screen, entry)))
      : h.div
          .class('settings-rows')
          .children(h.p.class('settings-row settings-row-empty').children('No saved notes.')),
    clearable &&
      h.div.class('settings-row-control').children(
        h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs' }))
          .attr('type', 'button')
          .disabled(disabled)
          .on('click', Message.RequestedRemoval({ id: null }))
          .children(view.entries.length ? 'Clear memory' : 'Reset access'),
      ),
  ]
}

const noteActions = (h: H, { model, view, writable }: Screen) => {
  const disabled = !writable || !browsing(model) || view.entries.length >= memoryEntryLimit

  return h.div.class('settings-row-control').children(
    h.button
      .class(buttonClass({ variant: 'secondary', size: 'xs' }))
      .attr('type', 'button')
      .disabled(disabled)
      .on('click', Message.StartedNote({ kind: 'Preference' }))
      .children('Add preference'),
    view.project &&
      h.button
        .class(buttonClass({ variant: 'secondary', size: 'xs' }))
        .attr('type', 'button')
        .disabled(disabled)
        .on('click', Message.StartedNote({ kind: 'Decision' }))
        .children('Add decision'),
  )
}

export const memoryNotes = (h: H, screen: Screen) => {
  const { panel } = screen.model
  const editing = panel._tag === 'Editing'
  const removing = panel._tag === 'Removing'

  return h.section
    .class('settings-section')
    .attr('aria-labelledby', 'memory-notes')
    .children(
      h.div.class('settings-section-header').children(
        h.h2
          .class('settings-section-title')
          .attr('id', 'memory-notes')
          .children(editing ? editorTitle(panel.draft) : 'Saved notes'),
        !editing && !removing && noteActions(h, screen),
      ),
      editing
        ? noteEditor(h, screen, panel.draft)
        : removing
          ? removal(h, screen, panel.id)
          : noteList(h, screen),
    )
}
