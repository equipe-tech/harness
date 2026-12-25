import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import { ReturnFocus } from '#components/ReturnFocus'

import { blankEditor } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { defaultPreferences } from './settings/preferences.ts'
import { CancelThreadRun } from './workspace/components/Composer.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import { PanelWidth } from './workspace/components/Workers.ts'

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

const badge = HtmlLocator.role('button', { name: 'Workers: 1 running, 1 waiting' })
const panel = HtmlLocator.role('complementary', { name: 'Environment' })
const separator = HtmlLocator.role('separator', { name: 'Resize the environment panel' })

const openWorker = (title: string) =>
  scene()
    .click(badge)
    .click(HtmlLocator.role('button', { name: title }))
    .expectMount(PanelWidth({ width: 420 }))
    .mounted(ReturnFocus)
    .expect(separator)
    .toHaveAttribute('aria-valuenow', '420')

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
    .click(HtmlLocator.role('button', { name: 'Open the environment panel' }))
    .expect(Locator.inside(Locator.inside(overview, waitingRow), Locator.text('12s')))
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

test('ignores Escape while the maximized workers panel covers the running coordinator', () => {
  const runId = RunId.make('run-coordinator')
  const maximize = HtmlLocator.role('button', { name: 'Maximize the environment panel' })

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

test('folds the finished workers of a long list and keeps the active ones in view', () => {
  const finished = Array.from({ length: 6 }, (_, index) => ({
    ...summary(`worker-done-${index}`, `Finished ${index}`, 'Done', id),
    lastActivityAt: index,
  }))

  const overview = HtmlLocator.role('region', { name: 'All workers' })

  const view = openWorker('Audit src/api')
    .keepPending('worker')
    .loaded('workspace', { ...workspace, threads: [coordinator, ...finished, running, waiting] })
    .loaded('thread', detail(coordinator, [...finished, running, waiting]))
    .click(Locator.inside(panel, HtmlLocator.role('button', { name: 'Overview' })))

  const titles = () =>
    view
      .all(Locator.inside(overview, HtmlLocator.role('listitem')))
      .map((row) => row.children?.find(({ attrs }) => attrs?.['title'])?.attrs?.['title'])

  const folded = ['Audit src/api', 'Audit src/pdf', 'Finished 5', 'Finished 4', 'Finished 3']

  expect(titles()).toEqual(folded)

  view.click(Locator.inside(overview, HtmlLocator.role('button', { name: 'Show 3 more' })))

  expect(titles()).toEqual([...folded, 'Finished 2', 'Finished 1', 'Finished 0'])

  view.click(Locator.inside(overview, HtmlLocator.role('button', { name: 'Show less' })))

  expect(titles()).toEqual(folded)
})

test('names the role and settings of a worker in Overview and above its conversation', () => {
  const overview = HtmlLocator.role('region', { name: 'All workers' })
  const details = HtmlLocator.role('group', { name: 'Worker details' })
  const row = (name: RegExp) => Locator.inside(overview, HtmlLocator.role('button', { name }))
  const identity = Locator.text('reviewer \u00b7 gpt-6.2-sol \u00b7 high \u00b7 fast')

  openWorker('Audit src/api')
    .keepPending('worker')
    .loaded('thread', {
      ...detail(coordinator, [done, running, waiting]),
      workerProfiles: [
        {
          id: running.id,
          name: 'reviewer',
          settings: { model: 'gpt-6.2-sol', thinking: 'high', speed: 'fast' },
        },
      ],
    })
    .expect(Locator.inside(details, identity))
    .toExist()
    .expect(Locator.inside(details, Locator.text('Audit src/api')))
    .toExist()
    .click(Locator.inside(panel, HtmlLocator.role('button', { name: 'Overview' })))
    .expect(Locator.inside(row(/^Audit src\/api/u), identity))
    .toExist()
    .expect(Locator.inside(row(/^Audit src\/cli/u), identity))
    .toBeAbsent()
    .expect(details)
    .toBeAbsent()
})

test('stops counting run time above the conversation of a finished worker', () => {
  const details = HtmlLocator.role('group', { name: 'Worker details' })

  const finished = {
    ...running,
    status: 'Done' as const,
    runStartedAt: 5000,
    lastActivityAt: 20_000,
  }

  openWorker('Audit src/api')
    .keepPending('worker')
    .loaded('workspace', { ...workspace, threads: [coordinator, waiting, finished, done] })
    .subscription('sidebar-clock', AppMessage.UpdatedSidebarTime({ now: 80_000 }))
    .expect(Locator.inside(details, Locator.text('Last active 1m ago')))
    .toExist()
})

test('closes only the worker tab and lets the user reopen it from Overview', () => {
  const worker = HtmlLocator.role('button', { name: 'Audit src/api' })
  const tab = Locator.inside(HtmlLocator.role('navigation', { name: 'Environment views' }), worker)
  const overview = HtmlLocator.role('region', { name: 'All workers' })
  const maximize = HtmlLocator.role('button', { name: 'Maximize the environment panel' })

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
