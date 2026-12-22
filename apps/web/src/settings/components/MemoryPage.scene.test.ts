import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { MemoryError, privateMemory } from '@harness/contracts/memory'
import type { MemoryView } from '@harness/contracts/memory'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { issued } from '../../app-scene.test-utils.ts'
import { button } from '../../projects/components/project-dialog-play.test-utils.ts'
import { initialMemory } from '../memory-page.ts'
import { MemoryPageNoDeps, UpdateMemory, RefreshMemory } from './MemoryPage.ts'

const initial: MemoryView = { project: null, entries: [], version: 'a', policy: privateMemory }
const note = { kind: 'Preference', topic: 'Language', text: 'Portuguese', source: null } as const

const written = {
  ...initial,
  entries: [{ ...note, id: 'note', available: true, updatedAt: 1 }],
  version: 'b',
}

const toggle = HtmlLocator.role('switch', { name: 'Use personal preferences' })
const body = HtmlLocator.label('Preference')
const save = button('Save note')

const preferences = (value: MemoryView = initial) =>
  HtmlScene.start(MemoryPageNoDeps, { live: true, threads: [] })
    .loaded('projects', [])
    .loaded('memory', value)

test('uses the last input immediately and updates the new note if typing continues while saving', () => {
  preferences()
    .click(button('Add preference'))
    .type(HtmlLocator.label('Topic'), 'Language')
    .type(body, 'Port')
    .type(body, 'Portuguese')
    .click(save)
    .expectExact(
      issued(
        UpdateMemory.make({
          project: null,
          version: 'a',
          change: { _tag: 'Save', id: null, note },
        }),
      ),
    )
    .keepPending(UpdateMemory)
    .type(body, 'Portuguese (Brazil)')
    .expect(button('Saving…'))
    .toBeDisabled()
    .resolve(UpdateMemory, { ...written, savedId: 'note' })
    .loaded('memory', written)
    .expect(body)
    .toHaveValue('Portuguese (Brazil)')
    .click(save)
    .expectExact(
      issued(
        UpdateMemory.make({
          project: null,
          version: 'b',
          change: { _tag: 'Save', id: 'note', note: { ...note, text: 'Portuguese (Brazil)' } },
        }),
      ),
    )
})

test('a reversal made during a save stays visible and requires its own confirmation', () => {
  const disabled = { ...privateMemory, enabled: false }
  const changed = { ...initial, version: 'c', policy: disabled }

  preferences()
    .click(toggle)
    .click(toggle)
    .expect(button('Save access'))
    .toBeAbsent()
    .click(toggle)
    .click(button('Save access'))
    .expectExact(
      issued(
        UpdateMemory.make({
          project: null,
          version: 'a',
          change: { _tag: 'Configure', policy: disabled },
        }),
      ),
    )
    .keepPending(UpdateMemory)
    .click(toggle)
    .resolve(UpdateMemory, { ...changed, savedId: null })
    .loaded('memory', changed)
    .expect(toggle)
    .toHaveAttribute('aria-checked', 'true')
    .click(button('Save access'))
    .expectExact(
      issued(
        UpdateMemory.make({
          project: null,
          version: 'c',
          change: { _tag: 'Configure', policy: privateMemory },
        }),
      ),
    )
})

test('an external edit needs review before the draft can replace it', () => {
  const current = {
    ...written,
    version: 'c',
    entries: written.entries.map((entry) => ({ ...entry, text: 'German' })),
  }

  preferences(written)
    .click(button('Edit Language'))
    .type(body, 'French')
    .click(save)
    .fail(UpdateMemory, new MemoryError({ reason: 'Changed' }))
    .expect(save)
    .toBeDisabled()
    .resolve(RefreshMemory, Component.noop)
    .loaded('memory', current)
    .expect(Locator.text('Language · German'))
    .toExist()
    .expect(body)
    .toHaveValue('French')
    .expect(save)
    .toBeDisabled()
    .click(button('Keep my draft'))
    .click(save)
    .expectExact(
      issued(
        UpdateMemory.make({
          project: null,
          version: 'c',
          change: { _tag: 'Save', id: 'note', note: { ...note, text: 'French' } },
        }),
      ),
    )
})

test('external updates invalidate a destructive confirmation and cannot replace its target', () => {
  preferences(written)
    .click(button('Forget Language'))
    .loaded('memory', { ...initial, version: 'd' })
    .expect(button('Forget note'))
    .toBeDisabled()
    .click(button('Cancel'))
    .expect(Locator.text('No saved notes.'))
    .toExist()
    .props({ live: false, threads: [] })
    .expect(button('Add preference'))
    .toBeDisabled()
    .expect(toggle)
    .toBeDisabled()
})

test('a failed refresh during an edit lets the user leave the unavailable project', () => {
  const scope = HtmlLocator.role('combobox', { name: 'Manage memory' })

  preferences(written)
    .click(button('Edit Language'))
    .type(body, 'French')
    .loadFailed('memory', new MemoryError({ reason: 'Unavailable' }))
    .expect(save)
    .toBeAbsent()
    .expect(body)
    .toHaveValue('French')
    .click(button('Cancel'))
    .expect(body)
    .toBeAbsent()
    .expect(scope)
    .toBeDisabled(false)
})

const project = '/work/atlas'
const plan = { thread: ThreadId.make('plan'), sequence: 3, revision: 2 }
const review = { thread: ThreadId.make('review'), sequence: 7, revision: 1 }

const threads = [
  { id: plan.thread, project, title: 'Planning' },
  { id: review.thread, project, title: 'Review' },
]

const decision = {
  id: 'units',
  kind: 'Decision',
  topic: 'Units',
  text: 'Metric',
  available: true,
  updatedAt: 1,
} as const

const cited = (source: typeof plan, version: string): MemoryView => ({
  project,
  version,
  policy: privateMemory,
  entries: [{ ...decision, source }],
})

const atlas = () =>
  HtmlScene.start(MemoryPageNoDeps, { live: true, threads })
    .given(initialMemory(project))
    .loaded('projects', [{ name: 'Atlas', path: project, shown: '~/atlas' }])
    .loaded('memory', cited(plan, 'a'))

test('a text edit adopts the source that changed elsewhere after naming it for review', () => {
  atlas()
    .click(button('Edit Units'))
    .loaded('evidence', { events: [{ source: plan, label: 'user', excerpt: 'Use metric.' }] })
    .type(HtmlLocator.label('Decision'), 'Metric only')
    .loaded('memory', cited(review, 'b'))
    .expect(Locator.text('Saved source: Review · #7'))
    .toExist()
    .click(button('Keep my draft'))
    .loaded('evidence', { events: [{ source: review, label: 'user', excerpt: 'Confirmed.' }] })
    .click(button('Save note'))
    .expectExact(
      issued(
        UpdateMemory.make({
          project,
          version: 'b',
          change: {
            _tag: 'Save',
            id: 'units',
            note: { kind: 'Decision', topic: 'Units', text: 'Metric only', source: review },
          },
        }),
      ),
    )
})

test('a source picked in the draft survives a different change made elsewhere', () => {
  const picked = { ...plan, sequence: 1 }

  atlas()
    .click(button('Edit Units'))
    .loaded('evidence', { events: [{ source: plan, label: 'user', excerpt: 'Use metric.' }] })
    .click(button('Change source'))
    .loaded('evidence', { events: [{ source: picked, label: 'user', excerpt: 'Which units?' }] })
    .click(button('Use #1 · user'))
    .loaded('evidence', { events: [{ source: picked, label: 'user', excerpt: 'Which units?' }] })
    .loaded('memory', cited(review, 'b'))
    .expect(Locator.text('Saved source: Review · #7'))
    .toExist()
    .click(button('Keep my draft'))
    .click(button('Save note'))
    .expectExact(
      issued(
        UpdateMemory.make({
          project,
          version: 'b',
          change: {
            _tag: 'Save',
            id: 'units',
            note: { kind: 'Decision', topic: 'Units', text: 'Metric', source: picked },
          },
        }),
      ),
    )
})

test('an open source follows the citation of the refreshed note', () => {
  atlas()
    .click(button('Source'))
    .loaded('evidence', { events: [{ source: plan, label: 'user', excerpt: 'Use metric.' }] })
    .expect(Locator.text('Use metric.'))
    .toExist()
    .loaded('memory', cited(review, 'b'))
    .loaded('evidence', { events: [{ source: review, label: 'user', excerpt: 'Confirmed.' }] })
    .expect(Locator.text('Confirmed.'))
    .toExist()
})

test('a failed older source page can return to the newer page', () => {
  const page = { events: [{ source: plan, label: 'user', excerpt: 'Use metric.' }], before: 3 }

  atlas()
    .click(button('Edit Units'))
    .loaded('evidence', page)
    .click(button('Change source'))
    .loaded('evidence', page)
    .click(button('Older'))
    .loadFailed('evidence', new MemoryError({ reason: 'Unavailable' }))
    .click(button('Newer'))
    .loaded('evidence', page)
    .expect(button('Use #3 · user'))
    .toExist()
})
