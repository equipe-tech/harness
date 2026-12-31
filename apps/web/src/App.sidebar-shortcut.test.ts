import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Component } from 'effect/ui'
import { HtmlLocator } from 'effect/ui/html/testing'

import { blankEditor, threadDetail, threadScene, threadSummary } from './app-scene.test-utils.ts'
import { SaveShellLayout } from './workspace/shell-layout.ts'

const notes = threadSummary({ id: ThreadId.make('notes'), title: 'Notes' })

test('mod+b hides and shows the sidebar while the user types', () => {
  threadScene({ threads: [notes], preview: false })(threadDetail(notes))
    .expectMount(blankEditor)
    .fireDocument('keydown', { key: 'b', meta: true, editable: true })
    .resolve(SaveShellLayout, Component.noop)
    .expect(HtmlLocator.role('button', { name: 'Expand workspace sidebar' }))
    .toExist()
    .fireDocument('keydown', { key: 'b', ctrl: true, editable: true })
    .resolve(SaveShellLayout, Component.noop)
    .expect(HtmlLocator.role('button', { name: 'Collapse workspace sidebar' }))
    .toExist()
})
