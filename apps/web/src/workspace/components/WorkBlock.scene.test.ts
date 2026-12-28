import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { TimelineEntry, WorkStep } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { ReturnFocus } from '#components/ReturnFocus'

import type { WorkDisplay } from '../../settings/preferences.ts'
import { FollowWorkSteps } from '../work-step-scroll.ts'
import { KeepWorkFocus, WorkBlock } from './WorkBlock.ts'

type Work = Extract<TimelineEntry, { _tag: 'Work' }>

const scene = (work: Work, display: WorkDisplay = 'Recent') =>
  HtmlScene.start(WorkBlock, {
    thread: ThreadId.make('work-list'),
    work,
    active: true,
    worker: false,
    display,
  }).expectMount(KeepWorkFocus())

const rangeFocus = ReturnFocus({ container: '.work', target: '.work-summary' })
const list = HtmlLocator.role('list', { name: 'Steps' })
const row = Locator.inside(list, HtmlLocator.role('listitem'))
const summary = HtmlLocator.role('button', { name: /^\d+ calls? ·/u })
const title = Locator.inside(summary, Locator.className('work-title'))
const duration = Locator.className('work-duration')

const live = { _tag: 'Work', sequence: 1, open: true, startedAt: 1000, finishedAt: null } as const

const command = {
  _tag: 'Tool',
  sequence: 1,
  kind: 'Command',
  name: 'exec_command',
  target: '',
  status: 'Running',
  startedAt: 1000,
  finishedAt: null,
} as const

test('previews the latest six steps and keeps every step visible after a manual expansion', () => {
  const recent = [
    'src/plan.ts',
    'src/notes.ts',
    'src/index.ts',
    'src/audit.ts',
    'src/fix.ts',
    'src/checks.ts',
  ]

  const all = ['src/missing.ts', ...recent]

  const reads = all.map((target, index): WorkStep => ({
    _tag: 'Tool',
    sequence: index + 1,
    kind: 'Read',
    name: 'read',
    target,
    status: index === 0 ? 'Failed' : 'Completed',
    startedAt: 2000,
    finishedAt: 3000,
  }))

  const work = { ...live, steps: reads }
  const view = scene({ ...live, steps: reads.slice(0, 1) })
  const rows = () => view.all(row).map((item) => Locator.textOf(item).match(/src\/\w+\.ts/u)?.[0])

  expect(rows()).toEqual(['src/missing.ts'])

  view.props((props) => ({ ...props, work }))

  expect(rows()).toEqual(recent)

  view
    .expectMount(rangeFocus)
    .expect(HtmlLocator.role('button', { name: /1 failed/u }))
    .toExist()
    .click(HtmlLocator.role('button', { name: /show all/iu }))

  expect(rows()).toEqual(all)

  view.expectMount(FollowWorkSteps()).props((props) => ({
    ...props,
    active: false,
    work: { ...work, open: false, finishedAt: 4000 },
  }))

  expect(rows()).toEqual(all)
})

test('shows a lone completed tool directly only after its block closes', () => {
  const steps = [{ ...command, status: 'Completed', finishedAt: 1450 }] as const

  scene({ ...live, steps }, 'Summary')
    .expect(summary)
    .toHaveAttribute('aria-expanded', 'false')
    .expect(list)
    .toBeAbsent()
    .props((props) => ({ ...props, work: { ...props.work, open: false, finishedAt: 2000 } }))
    .expect(HtmlLocator.role('button'))
    .toBeAbsent()
    .expect(Locator.inside(row, Locator.text('Ran a command')))
    .toExist()
    .expect(Locator.inside(row, duration))
    .toHaveText('450ms')
})

test('keeps retry details accessible alongside one completed tool', () => {
  scene({
    ...live,
    open: false,
    finishedAt: 4000,
    steps: [
      { ...command, status: 'Completed', finishedAt: 2400 },
      { _tag: 'Retry', sequence: 2, attempt: 1, reason: 'StreamFailed', retryAt: 3000 },
    ],
  })
    .expect(title)
    .toHaveText('1 call · command · retried once')
    .click(summary)
    .expect(Locator.inside(list, Locator.text('Retry 1: the response stream failed')))
    .toExist()
})

test('a manual expansion does not override a different display setting', () => {
  const steps = Array.from({ length: 7 }, (_, index) => ({ ...command, sequence: index + 1 }))
  const view = scene({ ...live, steps: steps.slice(0, 6) }, 'Summary')

  view.expect(list).toBeAbsent().click(HtmlLocator.role('button'))

  expect(view.all(row)).toHaveLength(6)

  view
    .expectMount(Locator.className('work-steps-full'), FollowWorkSteps())
    .expect(list)
    .toHaveAttribute('tabindex', '0')
    .props((props) => ({ ...props, work: { ...live, steps } }))

  expect(view.all(row)).toHaveLength(7)

  view
    .expectMount(FollowWorkSteps())
    .expectMount(rangeFocus)
    .props((props) => ({ ...props, display: 'Recent' }))

  expect(view.all(row)).toHaveLength(6)

  view
    .props((props) => ({ ...props, display: 'Zen' }))
    .expect(list)
    .toBeAbsent()
})

test('full display follows all steps and lets the reader switch to the latest six', () => {
  const steps = Array.from({ length: 8 }, (_, index) => ({
    ...command,
    kind: 'Read' as const,
    name: 'read',
    sequence: index + 1,
    target: `file-${index + 1}.ts`,
  }))

  const view = scene({ ...live, steps }, 'Full')

  view
    .expectMount(FollowWorkSteps())
    .expectMount(rangeFocus)
    .expect(list)
    .toHaveAttribute('tabindex', '0')

  expect(view.all(row)).toHaveLength(8)

  view
    .click(HtmlLocator.role('button', { name: /show latest/iu }))
    .expect(list)
    .toHaveAttribute('start', '3')

  expect(view.all(row)).toHaveLength(6)

  view
    .expect(Locator.text('file-1.ts', { exact: false }))
    .toBeAbsent()
    .expect(Locator.text('file-2.ts', { exact: false }))
    .toBeAbsent()
    .props((props) => ({ ...props, work: { ...props.work, open: false, finishedAt: 2000 } }))
    .expect(summary)
    .toHaveAttribute('aria-expanded', 'false')
    .expect(list)
    .toBeAbsent()
})

test('keeps a tool call running after a message closes its work block', () => {
  scene({ ...live, open: false, finishedAt: 2000, steps: [command] })
    .click(summary)
    .expect(row)
    .toHaveText('Running a command')
    .props((props) => ({ ...props, active: false }))
    .expect(row)
    .toHaveText('Ran a commandinterrupted')
})

test('shows the line counts of a patch only after the patch completes', () => {
  const patch = {
    _tag: 'Tool',
    kind: 'Edit',
    name: 'apply_patch',
    target: 'src/invoices.ts',
    changes: { added: 2, removed: 1 },
    startedAt: 1000,
    finishedAt: 2000,
  } as const

  scene({
    ...live,
    steps: [
      { ...patch, sequence: 1, status: 'Completed' },
      { ...patch, sequence: 2, status: 'Interrupted' },
    ],
  })
    .expect(Locator.className('step-changes'))
    .toHaveText('+2−1')
})
