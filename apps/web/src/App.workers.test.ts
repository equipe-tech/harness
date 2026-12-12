import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import { ReturnFocus } from '#components/ReturnFocus'

import { AppMessage } from './app-state.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { defaultPreferences } from './settings/preferences.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { CancelThreadRun } from './workspace/components/Composer.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import { PanelWidth } from './workspace/components/Workers.ts'
import { emptyMessage } from './workspace/message-draft.ts'

const blankEditor = ChipEditor({
  value: emptyMessage,
  readOnly: false,
  acceptsImages: false,
  autofocus: true,
})

const id = ThreadId.make('coordinator')

const summary = (
  thread: string,
  title: string,
  status: ThreadSummary['status'],
  coordinator?: ThreadId,
): ThreadSummary => ({
  id: ThreadId.make(thread),
  project: '/work/harness',
  projectName: 'harness',
  title,
  provider: 'Codex',
  status,
  lastActivityAt: null,
  ...(coordinator && { coordinator }),
})

const coordinator = summary('coordinator', 'Audit money rounding', 'Running')
const waiting = summary('worker-pdf', 'Audit src/pdf', 'Waiting', id)
const running = summary('worker-api', 'Audit src/api', 'Running', id)
const done = summary('worker-cli', 'Audit src/cli', 'Done', id)

const workspace: Workspace = { threads: [coordinator, waiting, running, done], preview: false }

const detail = (thread: ThreadSummary, workers?: ReadonlyArray<ThreadSummary>): ThreadDetail => ({
  ...thread,
  sequence: 0,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
  ...(workers && { workers: workers.map((worker) => worker.id) }),
})

const said = (thread: ThreadDetail, text: string): ThreadDetail => ({
  ...thread,
  sequence: 1,
  timeline: [{ _tag: 'Message', sequence: 1, role: 'Assistant', text, sentAt: null }],
})

const scene = () =>
  HtmlScene.start(AppNoDeps, { selected: id })
    .mounted(RailWidth)
    .loaded('workspace', workspace)
    .loaded('thread', detail(coordinator, [done, running, waiting]))
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)

const sidebar = HtmlLocator.role('complementary', { name: 'Workspace' })
const badge = HtmlLocator.role('button', { name: 'Workers: 1 running, 1 waiting' })
const panel = HtmlLocator.role('complementary', { name: 'Workers' })
const separator = HtmlLocator.role('separator', { name: 'Resize the workers panel' })

const openWorker = (title: string) =>
  scene()
    .click(badge)
    .click(HtmlLocator.role('button', { name: title }))
    .expectMount(PanelWidth({ width: 420 }))
    .mounted(ReturnFocus)
    .expect(separator)
    .toHaveAttribute('aria-valuenow', '420')

test('keeps worker threads out of the sidebar thread lists', () => {
  const view = scene()

  expect(
    view.all(Locator.inside(sidebar, HtmlLocator.role('button', { name: /Audit src/u }))),
  ).toEqual([])

  view.expect(Locator.inside(sidebar, Locator.text('Audit money rounding'))).toExist()
})

test('opens a worker from the tray in a panel without a composer', () => {
  const view = openWorker('Audit src/pdf').loaded('worker', detail(waiting))

  view
    .expect(HtmlLocator.role('region', { name: 'Worker conversation' }))
    .toExist()
    .expect(Locator.inside(panel, HtmlLocator.role('button', { name: 'Audit src/pdf' })))
    .toHaveAttribute('aria-pressed', 'true')

  expect(view.all(HtmlLocator.role('textbox', { name: 'Message draft' }))).toHaveLength(1)
  expect(view.all(Locator.inside(panel, HtmlLocator.role('textbox')))).toEqual([])
})

test('shows elapsed worker run time in the composer tray across tool activity', () => {
  const active = { ...running, runStartedAt: 5000, lastActivityAt: 78_000 }
  const pausedForAnswer = { ...waiting, runStartedAt: 15_000, lastActivityAt: 70_000 }
  const tray = HtmlLocator.role('group', { name: 'Active workers' })
  const waitingRow = HtmlLocator.role('button', { name: /^Audit src\/pdf/u })
  const waitingInTray = Locator.inside(tray, waitingRow)
  const overview = HtmlLocator.role('region', { name: 'All workers' })

  scene()
    .loaded('workspace', { ...workspace, threads: [coordinator, pausedForAnswer, active, done] })
    .click(badge)
    .subscription('sidebar-clock', AppMessage.UpdatedSidebarTime({ now: 80_000 }))
    .expect(Locator.inside(tray, Locator.text('for 1m 15s')))
    .toExist()
    .expect(Locator.inside(waitingInTray, Locator.text('for 1m 5s')))
    .toExist()
    .loaded('workspace', {
      ...workspace,
      threads: [coordinator, pausedForAnswer, { ...active, lastActivityAt: 81_000 }, done],
    })
    .subscription('sidebar-clock', AppMessage.UpdatedSidebarTime({ now: 82_000 }))
    .expect(Locator.inside(tray, Locator.text('for 1m 17s')))
    .toExist()
    .expect(Locator.inside(waitingInTray, Locator.text('for 1m 7s')))
    .toExist()
    .click(HtmlLocator.role('button', { name: 'Open the workers panel' }))
    .expect(Locator.inside(Locator.inside(overview, waitingRow), Locator.text('12s')))
    .toExist()
})

test('shows activity age in the composer tray when the worker run start is unknown', () => {
  const active = { ...running, lastActivityAt: 78_000 }
  const tray = HtmlLocator.role('group', { name: 'Active workers' })
  const row = HtmlLocator.role('button', { name: /^Audit src\/api/u })

  scene()
    .loaded('workspace', { ...workspace, threads: [coordinator, waiting, active, done] })
    .click(badge)
    .subscription('sidebar-clock', AppMessage.UpdatedSidebarTime({ now: 82_000 }))
    .expect(Locator.inside(Locator.inside(tray, row), Locator.text('4s ago')))
    .toExist()
})

test('shows a running worker beside its running coordinator', () => {
  const chat = HtmlLocator.role('region', { name: 'Conversation timeline' })
  const workerChat = HtmlLocator.role('region', { name: 'Worker conversation' })

  openWorker('Audit src/api')
    .loaded('thread', said(detail(coordinator, [done, running, waiting]), 'Split the audit.'))
    .loaded('worker', said(detail(running), 'Reading src/api.'))
    .expect(Locator.inside(chat, Locator.text('Split the audit.')))
    .toExist()
    .expect(Locator.inside(chat, Locator.text('Reading src/api.')))
    .toBeAbsent()
    .expect(Locator.inside(workerChat, Locator.text('Reading src/api.')))
    .toExist()
    .expect(Locator.inside(workerChat, Locator.text('Split the audit.')))
    .toBeAbsent()
})

test('hides the coordinator chat while the workers panel is maximized', () => {
  const chat = HtmlLocator.role('region', { name: 'Conversation timeline' })
  const maximize = HtmlLocator.role('button', { name: 'Maximize the workers panel' })

  openWorker('Audit src/api')
    .loaded('worker', detail(running))
    .mounted(HtmlLocator.role('region', { name: 'Worker conversation' }), FollowLatestTurn)
    .click(maximize)
    .expect(chat)
    .toBeAbsent()
    .expect(HtmlLocator.role('region', { name: 'Worker conversation' }))
    .toExist()
    .click(maximize)
    .expect(chat)
    .toExist()
})

test('ignores Escape while the maximized workers panel covers the running coordinator', () => {
  const runId = RunId.make('run-coordinator')
  const maximize = HtmlLocator.role('button', { name: 'Maximize the workers panel' })

  const view = HtmlScene.start(AppNoDeps, {
    selected: id,
    initialPreferences: { ...defaultPreferences, escapeStopsRun: true },
  })
    .mounted(RailWidth)
    .loaded('workspace', workspace)
    .loaded('thread', { ...detail(coordinator, [done, running, waiting]), runId })
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)
    .click(badge)
    .click(HtmlLocator.role('button', { name: 'Audit src/api' }))
    .expectMount(PanelWidth({ width: 420 }))
    .mounted(ReturnFocus)
    .loaded('worker', detail(running))
    .mounted(HtmlLocator.role('region', { name: 'Worker conversation' }), FollowLatestTurn)
    .click(maximize)
    .fireDocument('keydown', { key: 'Escape' })
    .expectIgnored()
    .click(maximize)
    .fireDocument('keydown', { key: 'Escape' })
    .expectExact(CancelThreadRun)

  expect(view.pending.at(-1)?.command.args).toEqual({ id, runId })
})

test('lists every worker in delegation order on the Overview tab', () => {
  const view = openWorker('Audit src/api')
    .keepPending('worker')
    .click(Locator.inside(panel, HtmlLocator.role('button', { name: 'Overview' })))

  const rows = view.all(
    Locator.inside(HtmlLocator.role('region', { name: 'All workers' }), HtmlLocator.role('button')),
  )

  expect(rows.map((row) => row.attrs?.['title'])).toEqual([
    'Audit src/cli',
    'Audit src/api',
    'Audit src/pdf',
  ])
})

test('closes only the worker tab and lets the user reopen it from Overview', () => {
  const worker = HtmlLocator.role('button', { name: 'Audit src/api' })
  const tab = Locator.inside(HtmlLocator.role('navigation', { name: 'Worker views' }), worker)
  const overview = HtmlLocator.role('region', { name: 'All workers' })
  const maximize = HtmlLocator.role('button', { name: 'Maximize the workers panel' })

  openWorker('Audit src/api')
    .keepPending('worker')
    .click(maximize)
    .click(HtmlLocator.role('button', { name: 'Close worker tab' }))
    .expect(tab)
    .toBeAbsent()
    .expect(maximize)
    .toHaveAttribute('aria-pressed', 'true')
    .click(Locator.inside(overview, worker))
    .expect(tab)
    .toHaveAttribute('aria-pressed', 'true')
})

test('keeps the active workers tray open when closing an inactive worker tab', () => {
  openWorker('Audit src/api')
    .keepPending('worker')
    .click(HtmlLocator.role('button', { name: 'Overview' }))
    .click(badge)
    .click(HtmlLocator.role('button', { name: 'Close worker tab' }))
    .expect(HtmlLocator.role('group', { name: 'Active workers' }))
    .toExist()
    .expect(HtmlLocator.role('button', { name: 'Close worker tab' }))
    .toBeAbsent()
})

test('keeps the keyboard-resized panel width when closing the worker tab', () => {
  openWorker('Audit src/api')
    .keepPending('worker')
    .keydown(separator, 'ArrowLeft')
    .keydown(separator, 'ArrowLeft')
    .expect(separator)
    .toHaveAttribute('aria-valuenow', '452')
    .expectMount(PanelWidth({ width: 452 }))
    .keydown(separator, 'ArrowRight')
    .expect(separator)
    .toHaveAttribute('aria-valuenow', '436')
    .click(HtmlLocator.role('button', { name: 'Close worker tab' }))
    .expect(HtmlLocator.role('region', { name: 'All workers' }))
    .toExist()
    .expect(separator)
    .toHaveAttribute('aria-valuenow', '436')
})

test('collapses and expands the workspace sidebar from the title bar', () => {
  const collapse = HtmlLocator.role('button', { name: 'Collapse workspace sidebar' })
  const expand = HtmlLocator.role('button', { name: 'Expand workspace sidebar' })

  scene()
    .click(collapse)
    .expect(expand)
    .toHaveAttribute('aria-expanded', 'false')
    .expect(Locator.className('shell-rail-collapsed'))
    .toExist()
    .click(expand)
    .expect(collapse)
    .toHaveAttribute('aria-expanded', 'true')
    .expect(Locator.className('shell-rail-collapsed'))
    .toBeAbsent()
})

test('ends a drag only when its own pointer is released, wherever it is released', () => {
  openWorker('Audit src/api')
    .keepPending('worker')
    .fire(separator, 'pointerdown', { button: 0, x: 1000, pointerId: 1 })
    .expect(separator)
    .toHaveAttribute('data-resizing', '')
    .fireDocument('pointerup', { x: 400, pointerId: 2 })
    .expect(separator)
    .toHaveAttribute('data-resizing', '')
    .fireDocument('pointerup', { x: 700, pointerId: 1 })
    .expect(separator)
    .toHaveAttribute('data-resizing', false)
})

test('clamps a dragged panel width and restores it when the drag is cancelled', () => {
  const story = Story.start(AppNoDeps, { selected: id }).keepPending('workspace')
  const width = () => story.model.workerPanel.width

  story
    .send(AppMessage.StartedPanelResize({ x: 1000, pointer: 1 }))
    .send(AppMessage.MovedPanelResize({ x: 900, pointer: 1 }))

  const dragged = width()

  story.send(AppMessage.MovedPanelResize({ x: 200, pointer: 1 }))

  const widest = width()

  story.send(AppMessage.CancelledPanelResize())

  expect([dragged, widest, width()]).toEqual([520, 640, 420])
})

test('ends an active drag when the workers panel is maximized', () => {
  const story = Story.start(AppNoDeps, { selected: id })
    .keepPending('workspace')
    .send(AppMessage.StartedPanelResize({ x: 1000, pointer: 1 }))
    .send(AppMessage.MovedPanelResize({ x: 900, pointer: 1 }))
    .send(AppMessage.ToggledWorkerPanelSize())

  expect(story.model.workerPanel).toMatchObject({ maximized: true, resize: null, width: 520 })
})

test('removes the tray and the badge when the last active worker finishes', () => {
  const finished = [waiting, running, done].map((worker) => ({
    ...worker,
    status: 'Done' as const,
  }))

  scene()
    .click(badge)
    .expect(HtmlLocator.role('group', { name: 'Active workers' }))
    .toExist()
    .loaded('workspace', { threads: [coordinator, ...finished], preview: false })
    .expect(HtmlLocator.role('group', { name: 'Active workers' }))
    .toBeAbsent()
    .expect(HtmlLocator.role('button', { name: /^Workers:/u }))
    .toBeAbsent()
})

test('offers the workers panel only once the thread detail loads', () => {
  const opener = HtmlLocator.role('button', { name: 'Open the workers panel' })

  HtmlScene.start(AppNoDeps, { selected: id })
    .mounted(RailWidth)
    .loaded('workspace', workspace)
    .expect(opener)
    .toBeAbsent()
    .loaded('thread', detail(coordinator, [done, running, waiting]))
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)
    .expect(opener)
    .toExist()
})

test('hides the title bar workers button while the workers panel is open', () => {
  const opener = HtmlLocator.role('button', { name: 'Open the workers panel' })
  const overview = HtmlLocator.role('region', { name: 'All workers' })

  scene()
    .click(opener)
    .expect(overview)
    .toExist()
    .expect(opener)
    .toBeAbsent()
    .mounted(PanelWidth)
    .click(HtmlLocator.role('button', { name: 'Close the workers panel' }))
    .expect(overview)
    .toBeAbsent()
    .expect(opener)
    .toExist()
})

test('opens an empty workers panel for a thread without workers', () => {
  HtmlScene.start(AppNoDeps, { selected: id })
    .mounted(RailWidth)
    .loaded('workspace', { threads: [coordinator], preview: false })
    .loaded('thread', detail(coordinator))
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: 'Open the workers panel' }))
    .expect(HtmlLocator.role('region', { name: 'All workers' }))
    .toHaveText('Workers0')
})

test('leaves waiting workers out of the Activity count and rows', () => {
  const asking = summary('plan', 'Plan the release', 'Waiting')

  const view = HtmlScene.start(AppNoDeps, { selected: id })
    .mounted(RailWidth)
    .loaded('workspace', { threads: [asking, coordinator, waiting], preview: false })
    .loaded('thread', detail(coordinator, [waiting]))
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: /^Activity/u }))

  view.expect(HtmlLocator.role('button', { name: /^Activity/u })).toHaveText('Activity1')

  expect(
    view.all(Locator.inside(sidebar, HtmlLocator.role('button', { name: /Audit src/u }))),
  ).toEqual([])

  view.expect(Locator.inside(sidebar, Locator.text('Plan the release'))).toExist()
})

const conversationWithSharedSequences = (thread: ThreadDetail, text: string): ThreadDetail => ({
  ...thread,
  sequence: 4,
  timeline: [
    {
      _tag: 'Message',
      sequence: 1,
      role: 'User',
      text: 'https://github.com/owner/repo/issues/42',
      sentAt: null,
    },
    {
      _tag: 'Message',
      sequence: 2,
      role: 'Assistant',
      text: '[Pull request](https://github.com/owner/repo/pull/12)\n\n```ts\nconst a = 1\n```',
      sentAt: null,
    },
    {
      _tag: 'Work',
      sequence: 3,
      startedAt: null,
      finishedAt: null,
      open: false,
      steps: [{ _tag: 'Thought', sequence: 3, text }],
    },
    {
      _tag: 'Message',
      sequence: 4,
      role: 'Assistant',
      text: '```ts\nconst b = 2\n```',
      sentAt: null,
    },
  ],
})

test('opens a worker when links, thoughts, and code share sequences with its coordinator', () => {
  openWorker('Audit src/api')
    .loaded(
      'thread',
      conversationWithSharedSequences(
        detail(coordinator, [done, running, waiting]),
        'Split the audit.',
      ),
    )
    .loaded('worker', conversationWithSharedSequences(detail(running), 'Read src/api.'))
    .expect(HtmlLocator.role('region', { name: 'Worker conversation' }))
    .toExist()
})
