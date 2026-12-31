import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'
import { Locator } from 'effect/ui/testing'

import { blankEditor, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { button } from './button-locator.fixture.ts'
import type { BulkRun } from './workspace/bulk-threads.ts'
import { sidebarDrag } from './workspace/components/SidebarDrag.ts'
import { ArchiveThread } from './workspace/components/ThreadArchive.ts'
import { PinThread } from './workspace/thread-organization.ts'

const notes: ThreadSummary = {
  id: ThreadId.make('notes'),
  title: 'Notes',
  project: '/suite',
  projectName: 'Suite',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
}

const plan = { ...notes, id: ThreadId.make('plan'), title: 'Plan' }

const running = {
  ...notes,
  id: ThreadId.make('running'),
  title: 'Build',
  status: 'Running',
} as const

const failures = Locator.className('bulk-thread-items')

test('distinguishes a pending pin from an open run in a bulk archive report', () => {
  threadScene({ threads: [notes, plan, running], preview: false })(threadDetail(notes))
    .expectMount(blankEditor)
    .childEmit(Menu, 'thread-menu-notes', MenuEvents.Picked({ value: 'Pin' }))
    .keepPending(PinThread)
    .click(button('Select Notes'))
    .click(button('Select Plan'))
    .click(button('Select Build'))
    .click(button('Archive'))
    .expect(failures)
    .toHaveText('NotesChange in progressBuildRun still open')
})

test('Escape closes the Move panel before dismissing a newly arrived bulk failure', () => {
  const checks = { ...notes, id: ThreadId.make('checks'), title: 'Checks' }
  const report = HtmlLocator.role('alert')
  const move = Locator.text('Move to group', { exact: true })

  threadScene({ threads: [notes, plan, checks], preview: false })(threadDetail(notes))
    .expectMount(blankEditor)
    .click(button('Select Plan'))
    .click(button('Select Checks'))
    .click(button('Archive'))
    .keepPending(ArchiveThread)
    .keepPending(ArchiveThread)
    .click(button('Select Notes'))
    .childEmit(Menu, 'selection-options', MenuEvents.Picked({ value: 'Move' }))
    .expect(move)
    .toExist()
    .fail(ArchiveThread, new WorkspaceError({ reason: 'OpenRun' }))
    .expectMount(
      sidebarDrag(
        [notes, plan],
        {
          project: notes.project,
          expectedMemberships: [{ thread: notes.id, group: null }],
          anchor: notes.id,
        },
        AppMessage.DroppedThreads,
      ),
    )
    .expect(report)
    .toBeAbsent()
    .fireDocument('keydown', { key: 'Escape' })
    .expect(move)
    .toBeAbsent()
    .expect(report)
    .toHaveText('1 thread not archived')
    .fireDocument('keydown', { key: 'Escape' })
    .expect(report)
    .toBeAbsent()
})

const bulkRuns: ReadonlyArray<BulkRun> = Array.from({ length: 20 }, (_, run) => ({
  request: run + 1,
  action: 'Archive',
  reopens: null,
  items: Array.from({ length: 51 }, (_, row) => ({
    id: ThreadId.make(`failure-${run + 1}-${row + 1}`),
    title: `Run ${run + 1} row ${row + 1}`,
    request: row + 1,
    error: 'OpenRun',
    pending: false,
  })),
}))

test('mounts only one page of failures across runs and keeps the oldest report reachable', () => {
  const scene = HtmlScene.start(AppNoDeps, { selected: null })
    .given((model) => ({ ...model, bulkRuns }))
    .mounted(RailWidth)
    .loaded('workspace', { threads: [], preview: false })
    .keepPending('projects')

  const rows = Locator.inside(failures, HtmlLocator.role('listitem'))
  const row = (name: string) => Locator.inside(rows, Locator.text(name, { exact: true }))

  scene.expect(rows).toHaveCount(50)

  scene.expect(row('Run 20 row 50')).toExist()

  scene.click(button('Next')).expect(rows).toHaveCount(1)

  scene.expect(row('Run 20 row 51')).toExist()

  for (const _run of bulkRuns.slice(1)) {
    scene.click(button('Previous report')).expect(rows).toHaveCount(50)
  }

  scene.expect(row('Run 1 row 50')).toExist()

  scene.click(button('Next')).expect(row('Run 1 row 51')).toExist()

  scene.click(button('Dismiss')).expect(row('Run 1 row 51')).toBeAbsent()

  scene.expect(row('Run 20 row 51')).toExist()

  scene.expect(Locator.text('19 of 19', { exact: true })).toExist()
})
