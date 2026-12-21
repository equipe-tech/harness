import { test } from 'bun:test'

import { MemoryError, privateMemory } from '@harness/contracts/memory'
import type { MemoryView } from '@harness/contracts/memory'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { issued } from '../../app-scene.test-utils.ts'
import { button } from '../../projects/components/project-dialog-play.test-utils.ts'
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
    .loadFailed('memory', new MemoryError({ reason: 'Unavailable' }))
    .expect(save)
    .toBeAbsent()
    .click(button('Cancel'))
    .expect(scope)
    .toBeDisabled(false)
})
