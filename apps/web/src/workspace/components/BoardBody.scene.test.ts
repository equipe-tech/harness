import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Schema } from 'effect'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { AppMessage } from '../../app-state.ts'
import { button } from '../../button-locator.fixture.ts'
import { boardTask, claimedParser, openedBoard, parserTask } from '../board-page.fixture.ts'
import type { BoardView } from '../board-state.ts'
import type { OpenedBoard } from '../services/BoardWatch.ts'
import { api, boardScope, boardView, web } from './BoardBody.fixture.ts'
import { boardBody } from './BoardBody.ts'

const Board = Html.component({
  name: 'BoardBodyScene',
  props: Schema.Struct({
    view: Schema.declare((value): value is BoardView => typeof value === 'object'),
  }),
  model: Schema.Struct({}),
  message: AppMessage,
  events: AppMessage,
}).make({
  init: () => ({}),
  update: ($, message) => $.emit(message),
  view: (h) => h.main.children(boardBody(h, h.props.view)),
})

const scene = (...args: Parameters<typeof boardView>) =>
  HtmlScene.start(Board, { view: boardView(...args) })

const opened = (
  page: Partial<OpenedBoard>,
  choice?: Partial<BoardView['choice']>,
  change?: Partial<BoardView>,
) => scene({ _tag: 'Opened', page: openedBoard(page) }, choice, change)

const loading = (name: string) => HtmlLocator.role('progressbar', { name })
const region = (name: string) => HtmlLocator.role('region', { name })
const anyButton = HtmlLocator.role('button')
const claimed = (name: string, member: ThreadId) => boardTask(name, { _tag: 'Claimed', member })

test('a board that cannot be shown offers only the action that can help', () => {
  scene({ _tag: 'Loading' }).expect(loading('Loading the board')).toExist()

  scene({ _tag: 'Failed', reason: 'Unavailable' })
    .expect(HtmlLocator.role('alert'))
    .toHaveText('The board could not be opened.')
    .click(button('Try again'))
    .emitted(AppMessage.RetriedBoard(boardScope))

  scene({ _tag: 'Failed', reason: 'ServerOutdated' })
    .expect(HtmlLocator.role('alert'))
    .toHaveText(/Update it, then try again/u)
    .expect(anyButton)
    .toBeAbsent()

  scene({ _tag: 'Closed' })
    .expect(HtmlLocator.role('alert'))
    .toBeAbsent()
    .click(button('Load again'))
    .emitted(AppMessage.RetriedBoard(boardScope))

  scene({ _tag: 'Empty' }).expect(Locator.attr('data-state', 'Empty')).toHaveText('')
})

test('a team without tasks looks normal and shows nothing else', () => {
  opened({ open: [] })
    .expect(Locator.attr('data-state', 'Opened'))
    .toHaveText('No tasks yet. Agents add them here when they split the work.')
    .expect(HtmlLocator.role('alert'))
    .toBeAbsent()
})

test('only sections with tasks appear, and a task opens its own details in place', () => {
  const row = button('Port the parser, In progress')
  const detail = { ...claimedParser, expected: 'A passing test', needs: [] }

  opened({})
    .expect(HtmlLocator.role('heading'))
    .toHaveCount(1)
    .expect(Locator.attr('data-state', 'Opened'))
    .toHaveText('In progressPort the parserAPI')
    .expect(row)
    .toHaveAttribute('aria-expanded', 'false')
    .click(row)
    .emitted(AppMessage.ToggledBoardTask({ ...boardScope, task: parserTask }))

  opened({ detail: { ...detail, id: boardTask('other').id } }, { task: parserTask })
    .expect(row)
    .toHaveAttribute('aria-expanded', 'true')
    .expect(loading('Loading the task'))
    .toExist()
    .expect(Locator.text('A passing test'))
    .toBeAbsent()
})

test('task details name what they depend on and who changed them, and keep agent text inert', () => {
  const result = '**Done** <img src=x>\n[open](https://example.test)'
  const done = boardTask('Write it', { _tag: 'Completed', member: web.id })

  const view = opened(
    {
      finished: { tasks: [done] },
      detail: {
        ...done,
        expected: 'A fixture',
        needs: [{ id: parserTask, title: 'Port the parser', state: 'Claimed' }],
        outcome: { result, evidence: 'bun test' },
        lastResolution: {
          reason: 'No access',
          member: ThreadId.make('gone'),
          resolution: 'Access given',
        },
        lastEdit: { member: api.id, reason: 'Smaller scope' },
      },
    },
    { task: done.id },
  )

  const facts = view
    .all(Locator.tag('dt'))
    .map((term, index) => [
      Locator.textOf(term),
      view.all(Locator.tag('dd')).map(Locator.textOf)[index],
    ])

  expect(facts).toEqual([
    ['Result', result],
    ['Evidence', 'bun test'],
    ['Expected result', 'A fixture'],
    ['Depends on', 'Port the parser · In progress'],
    ['Was blocked because', 'No access'],
    ['Unblocked', 'Access givenFormer member'],
    ['Last change', 'Smaller scopeAPI'],
  ])
})

test('only a current member can be opened, and the open one is marked', () => {
  const archived = { ...web, id: ThreadId.make('archived'), title: 'Old plan' }

  opened(
    {
      open: [
        claimed('a', web.id),
        claimed('b', archived.id),
        claimed('c', ThreadId.make('deleted')),
      ],
    },
    {},
    { threads: [api, web, archived], selected: web.id },
  )
    .expect(button(/^Open /u))
    .toHaveCount(1)
    .expect(button('Open Web'))
    .toHaveAttribute('aria-current', 'true')
    .expect(Locator.text('Old plan'))
    .toExist()
    .expect(Locator.text('Former member'))
    .toExist()
    .click(button('Open Web'))
    .emitted(AppMessage.PickedThread({ id: web.id }))
})

test('a blocked task says why in its row until its details say it in full', () => {
  const blocked = boardTask('Ship it', {
    _tag: 'Blocked',
    member: api.id,
    reason: 'Support has not…',
  })

  const row = Locator.text('Support has not…', { exact: true })
  const detail = { ...blocked, expected: 'A release', needs: [] }

  opened({ open: [blocked] })
    .expect(row)
    .toExist()

  opened({ open: [blocked] }, { task: blocked.id })
    .expect(row)
    .toExist()

  opened(
    { open: [blocked], detail: { ...detail, outcome: { reason: 'Support has not answered.' } } },
    { task: blocked.id },
  )
    .expect(row)
    .toBeAbsent()
    .expect(Locator.text('Support has not answered.', { exact: true }))
    .toExist()
})

const stoppedFor = (member: ThreadId, stopped: 'ByUser' | 'Unexpected' = 'Unexpected') =>
  opened({
    open: [boardTask('Ship it', { _tag: 'Suspended', member }, { stopped })],
  })

test('a stopped task never sends the user to an owner that left', () => {
  stoppedFor(web.id)
    .expect(Locator.text(/^Write to the owner to continue/u))
    .toExist()

  stoppedFor(ThreadId.make('gone'))
    .expect(Locator.text('The owner left. Ask a member to take over.'))
    .toExist()
    .expect(Locator.text(/^Write to the owner/u))
    .toBeAbsent()

  stoppedFor(ThreadId.make('gone'), 'ByUser')
    .expect(Locator.text('The owner left. Ask a member to take over.'))
    .toExist()
})

test('a guarantee comes after the tasks and only when the Board has one', () => {
  const guarantee = { criteria: 'The build passes', reviewer: web.id, status: 'Ready' as const }

  opened({}).expect(region('Guaranteed result')).toBeAbsent()

  opened({ open: [], guarantee })
    .expect(Locator.attr('data-state', 'Opened'))
    .toHaveText(
      'No tasks yet. Agents add them here when they split the work.Guaranteed result · Ready for reviewThe build passesReviewer: Web',
    )

  opened({ guarantee: { ...guarantee, reviewer: null, status: 'Working' } })
    .expect(region('Guaranteed result'))
    .toHaveText('Guaranteed result · Not ready for reviewThe build passesNo reviewer')
})

test('finished tasks stay folded except an open one, and load older ones on request', () => {
  const tasks = ['a', 'b', 'c'].map((name) =>
    boardTask(name, { _tag: 'Completed', member: api.id }),
  )

  const finished = { tasks, before: 7 }
  const rows = button(/^[abc], Finished$/u)

  opened({ open: [], finished })
    .expect(rows)
    .toBeAbsent()
    .expect(button('Show older'))
    .toBeAbsent()
    .click(button('Finished, 3+'))
    .emitted(AppMessage.ToggledFinishedTasks(boardScope))

  opened({ open: [], finished }, { task: boardTask('b').id })
    .expect(rows)
    .toHaveCount(1)

  opened({ open: [], finished: { tasks } }, { finished: true })
    .expect(button('Finished, 3'))
    .toHaveAttribute('aria-expanded', 'true')
    .expect(rows)
    .toHaveCount(3)
    .expect(button('Show older'))
    .toBeAbsent()

  opened({ open: [], finished }, { finished: true, loading: 'Failed' })
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Could not load older tasks.')
    .click(button('Show older'))
    .emitted(AppMessage.RequestedOlderTasks({ ...boardScope, before: 7 }))
})
