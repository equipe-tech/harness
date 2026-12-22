import type { MemoryEvidence, MemorySource } from '@harness/contracts/memory'
import { Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import type { Html } from 'effect/ui/html'
import { makeSelect } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'

import { MemoryPageMessage as Message, sourceIncluded } from '../memory-page.ts'
import type {
  EntryDraft,
  MemoryEvidenceResult,
  MemoryPageModel,
  SourceThread,
} from '../memory-page.ts'
import { settingsSelectRow } from './SettingsSelect.ts'

type H = Html.H<typeof Message.Type>

type Evidence = MemoryEvidence['events'][number]

const Thread = makeSelect({ value: Schema.String })

const citation = (event: Evidence) => `#${event.source.sequence} · ${event.label}`

const failedSource = (h: H) =>
  h.p
    .class('settings-row-error')
    .attr('role', 'alert')
    .children('This source is no longer available.')

const reading = (h: H) =>
  h.p.class('settings-row-detail').attr('role', 'status').children('Loading source…')

export const sourceDetail = (
  h: H,
  source: MemorySource,
  result: MemoryEvidenceResult,
  threads: ReadonlyArray<SourceThread>,
) => {
  const current = threads.find((thread) => thread.id === source.thread)

  if (!current) {
    return failedSource(h)
  }

  if (result.waiting || AsyncResult.isInitial(result)) {
    return reading(h)
  }

  const event = AsyncResult.isSuccess(result) ? result.value.events[0] : undefined

  if (!event || !sourceIncluded(result, source)) {
    return failedSource(h)
  }

  return h.blockquote
    .class('memory-source')
    .children(
      h.p.class('settings-row-detail memory-wrap').children(current.title, ' · ', citation(event)),
      h.p.class('settings-row-title memory-wrap').children(event.excerpt),
    )
}

const sourceChoice = (h: H, event: Evidence) =>
  h.li.key(String(event.source.sequence)).children(
    h.button
      .class('memory-choice')
      .attrs({ type: 'button', 'aria-label': `Use ${citation(event)}` })
      .on('click', Message.PickedSource({ source: event.source }))
      .children(
        h.span.class('settings-row-detail').children(citation(event)),
        h.span.class('settings-row-title memory-wrap').children(event.excerpt),
      ),
  )

const pager = (h: H, newer: boolean, older: boolean) =>
  (newer || older) &&
  h.div.class('settings-row-control').children(
    h.button
      .class(buttonClass({ variant: 'secondary', size: 'xs' }))
      .attr('type', 'button')
      .disabled(!newer)
      .on('click', Message.ClickedNewer())
      .children('Newer'),
    h.button
      .class(buttonClass({ variant: 'secondary', size: 'xs' }))
      .attr('type', 'button')
      .disabled(!older)
      .on('click', Message.ClickedOlder())
      .children('Older'),
  )

const sourceList = (h: H, model: MemoryPageModel, result: MemoryEvidenceResult) => {
  if (result.waiting || AsyncResult.isInitial(result)) {
    return reading(h)
  }

  const newer = model.pages.length > 0

  if (AsyncResult.isFailure(result)) {
    return [failedSource(h), pager(h, newer, false)]
  }

  const { events, before } = result.value

  return [
    events.length
      ? h.ul
          .class('memory-choices')
          .attr('aria-label', 'Available sources')
          .children(events.map((event) => sourceChoice(h, event)))
      : h.p.class('settings-row-detail').children('No messages on this page.'),
    pager(h, newer, before !== undefined),
  ]
}

export const sourceField = (
  h: H,
  model: MemoryPageModel,
  { source, kind }: EntryDraft,
  result: MemoryEvidenceResult,
  threads: ReadonlyArray<SourceThread>,
) => {
  if (source) {
    return [
      h.div.class('settings-section-header').children(
        h.span.class('settings-row-title').children('Source'),
        h.button
          .class(buttonClass({ variant: 'secondary', size: 'xs' }))
          .attr('type', 'button')
          .on('click', Message.PickedSource({ source: null }))
          .children(kind === 'Decision' ? 'Change source' : 'Unlink source'),
      ),
      sourceDetail(h, source, result, threads),
    ]
  }

  const choices = threads.filter(({ project }) => project === model.project)
  const selected = choices.find(({ id }) => id === model.thread)

  return [
    settingsSelectRow(
      h,
      kind === 'Decision' ? 'Source thread' : 'Source thread (optional)',
      Thread,
      {
        key: 'memory-thread',
        open: model.menu === 'Thread',
        disabled: choices.length === 0,
        value: selected?.id ?? '',
        items: [
          { value: '', label: choices.length ? 'Choose thread' : 'No active threads' },
          ...choices.map(({ id, title }) => ({ value: id, label: title })),
        ],
        picked: (value) =>
          Message.PickedThread({ thread: choices.find(({ id }) => id === value)?.id ?? null }),
        changedOpen: (open) => Message.ChangedMenu({ menu: open ? 'Thread' : null }),
      },
    ),
    selected && h.div.class('memory-source-list').children(sourceList(h, model, result)),
  ]
}
