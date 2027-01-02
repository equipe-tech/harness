import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import { AppEvents } from './app-definition.ts'
import { threadSummary } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { directory, entry, id, waiting } from './window-attention.test-utils.ts'
import { FitComposerContext } from './workspace/components/ComposerContext.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import type { EnvironmentDirectory } from './workspace/environment-directory.ts'

const inbox = HtmlLocator.role('button', { name: /^Inbox/ })
const overview = Locator.className('inbox-overview')
const queueOf = (name: string) => Locator.inside(overview, HtmlLocator.role('region', { name }))
const rowsOf = (name: string) => Locator.inside(queueOf(name), Locator.className('inbox-row'))

const unread: ThreadSummary = threadSummary({
  id,
  title: 'Index invoices',
  status: 'Done',
  alert: { kind: 'Done', sequence: 7 },
})

const open = (environments: EnvironmentDirectory, threads: ReadonlyArray<ThreadSummary> = []) =>
  HtmlScene.start(AppNoDeps, { selected: null, desktop: true, directory: environments })
    .mounted(RailWidth)
    .loaded('workspace', { preview: false, threads })
    .keepPending('projects')

test('an empty Local reaches the question of Studio and the result of Build from the Inbox button', () => {
  const studio = entry('Studio', { threads: [waiting(4)] })
  const build = entry('Build', { threads: [unread] })

  open(directory('local', studio, build))
    .expect(inbox)
    .toHaveText('Inbox2')
    .click(inbox)
    .expect(Locator.text('All caught up.'))
    .toBeAbsent()
    .expect(Locator.text('1 waiting for you'))
    .toExist()
    .expect(rowsOf('Studio'))
    .toHaveCount(1)
    .click(rowsOf('Build'))
    .emitted(AppEvents.ChoseEnvironment({ id: 'build', thread: id }))
    .click(rowsOf('Studio'))
    .emitted(AppEvents.ChoseEnvironment({ id: 'studio', thread: id }))
})

test('the overview lists all nine questions of one environment', () => {
  const threads = Array.from({ length: 9 }, (_, index) => ({
    ...waiting(index + 1),
    id: ThreadId.make(`question-${index}`),
  }))

  open(directory('local', entry('Studio', { threads })))
    .expect(inbox)
    .toHaveText('Inbox9')
    .click(inbox)
    .expect(rowsOf('Studio'))
    .toHaveCount(9)
    .expect(Locator.text('9 waiting for you'))
    .toExist()
})

test('the overview offers an unconfirmed message of another environment by its own address', () => {
  const studio = entry('Studio', {
    sends: [
      {
        key: 'send:shared:original',
        state: 'Unconfirmed',
        title: 'Import',
        target: { thread: id },
      },
    ],
  })

  open(directory('local', studio))
    .click(inbox)
    .click(Locator.inside(queueOf('Studio'), HtmlLocator.role('button', { name: 'Open draft' })))
    .emitted(
      AppEvents.RelayedAlert({
        key: 'environment:["studio","send:shared:original"]',
        action: 'Open',
      }),
    )
})

test.each([
  ['no environment needs the user', entry('Studio')],
  [
    'the only one that did was removed',
    entry('Studio', { threads: [waiting(4)], state: 'Unavailable', reason: 'NotFound' }),
  ],
])('the Inbox is caught up when %s', (_, studio) => {
  const view = open(directory('local', studio))
    .expect(inbox)
    .toHaveText('Inbox')
    .click(inbox)
    .expect(Locator.text('All caught up.'))
    .toExist()

  expect(view.all(Locator.className('inbox-row'))).toEqual([])
})

const ended = [
  ['whose node was removed', { state: 'Unavailable', reason: 'NotFound', stale: true }],
  ['whose session ended', { state: 'Revalidate', reason: 'Pairing', stale: true }],
] as const

const askingLocal = (lost: (typeof ended)[number][1]): EnvironmentDirectory => ({
  active: 'studio',
  entries: [
    entry('Local', { threads: [{ ...waiting(2), title: 'Local question' }] }),
    entry('Studio', { ...lost, threads: [waiting(8)] }),
  ],
  preparing: null,
})

test.each(ended)(
  'the open environment %s leaves only the question of Local in the Inbox',
  (_, lost) => {
    const view = open(askingLocal(lost), [waiting(8)])
      .expect(inbox)
      .toHaveText('Inbox1')
      .expect(Locator.text('Import customers'))
      .toExist()
      .keepPending('thread')
      .keepPending('recentThread')
      .mounted(InsetTimeline)
      .mounted(FitComposerContext)
      .click(inbox)
      .expect(Locator.text('1 waiting for you'))
      .toExist()
      .expect(rowsOf('Local'))
      .toHaveCount(1)

    expect(
      view.all(Locator.className('inbox-row-title')).map((row) => Locator.textOf(row)),
    ).toEqual(['Local question'])

    view.click(rowsOf('Local')).emitted(AppEvents.ChoseEnvironment({ id: 'local', thread: id }))
  },
)

test.each(ended)('attention steps skip the open environment %s and keep its thread', (_, lost) => {
  const calm = threadSummary({ id: ThreadId.make('calm'), title: 'Release notes' })

  const story = Story.start(AppNoDeps, {
    selected: calm.id,
    desktop: true,
    directory: askingLocal(lost),
  })
    .loaded('workspace', { preview: false, threads: [calm, waiting(8)] })
    .keepPending('projects')
    .keepPending('thread')
    .keepPending('recentThread')
    .send(AppMessage.SteppedAttention({ step: 'Next' }))

  expect([story.model.selected, story.model.view]).toEqual([null, 'Threads'])
})
