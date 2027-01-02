import type { BoardTaskId } from '@harness/contracts/board'
import type { BoardTaskRow } from '@harness/contracts/board-view'
import type { ThreadId } from '@harness/contracts/ids'

import { icon } from '#components/Icon'

import type { RoomPart } from '../../app-room-view.ts'
import type { H } from '../../app-sheet.ts'
import { AppMessage } from '../../app-state.ts'
import { finishedList, openSections, taskRowKey, taskStates } from '../board-rows.ts'
import type { BoardPeople, OpenLabel } from '../board-rows.ts'
import { boardChoice } from '../board-state.ts'
import type { BoardView } from '../board-state.ts'
import type { BoardChoice } from '../room-panel.ts'
import type { OpenedBoard } from '../services/BoardWatch.ts'
import { boardPerson } from './BoardPerson.ts'

type Detail = NonNullable<OpenedBoard['detail']>

const sectionNotes: Partial<Record<OpenLabel, string>> = {
  Stopped: 'Write to the owner to continue, or ask another member to take over.',
  'Stopped by you': 'Write to the owner to continue.',
}

const fact = (h: H, term: string, value: RoomPart) =>
  h.div.key(term).children(h.dt.children(term), h.dd.children(value))

const outcomeFacts = (h: H, { state, outcome }: Detail) => {
  if (!outcome) {
    return []
  }

  return 'reason' in outcome
    ? [
        fact(
          h,
          state._tag === 'Cancelled' ? 'Cancelled because' : 'Blocked because',
          outcome.reason,
        ),
      ]
    : [fact(h, 'Result', outcome.result), fact(h, 'Evidence', outcome.evidence)]
}

const taskDetail = (h: H, detail: Detail, people: BoardPeople, selected: ThreadId | null) => {
  const { id, expected, needs, lastEdit, lastResolution, guaranteed } = detail

  const credited = (place: string, text: string, member: ThreadId) => [
    h.span.children(text),
    boardPerson(h, `${place}:${id}`, member, people, selected),
  ]

  return h.dl
    .class('board-facts')
    .children(
      outcomeFacts(h, detail),
      fact(h, 'Expected result', expected),
      needs.length > 0 &&
        fact(
          h,
          'Depends on',
          h.ul.children(
            needs.map((need) =>
              h.li
                .key(need.id)
                .children(
                  need.title,
                  h.span.class('board-note').children(` · ${taskStates[need.state]}`),
                ),
            ),
          ),
        ),
      lastResolution && [
        fact(h, 'Was blocked because', lastResolution.reason),
        fact(
          h,
          'Unblocked',
          credited('resolver', lastResolution.resolution, lastResolution.member),
        ),
      ],
      lastEdit && fact(h, 'Last change', credited('editor', lastEdit.reason, lastEdit.member)),
      guaranteed &&
        h.div.key('guaranteed').class('board-note').children('Part of the guaranteed result'),
    )
}

type Rows = {
  readonly view: Pick<BoardView, 'scope' | 'selected'>
  readonly people: BoardPeople
  readonly task: BoardTaskId | null
  readonly detail: Detail | undefined
}

const taskRow = (h: H, { view, people, task, detail }: Rows, row: BoardTaskRow, status: string) => {
  const { id, title, state } = row
  const open = id === task
  const shown = open && detail?.id === id ? detail : undefined

  return h.li
    .key(id)
    .class('board-task')
    .on('focusin', AppMessage.FocusedOverviewRow({ row: taskRowKey(id) }))
    .on('focusout', ({ within }) =>
      within ? undefined : AppMessage.FocusedOverviewRow({ row: null }),
    )
    .children(
      h.button
        .class('board-task-title')
        .attrs({
          type: 'button',
          'data-place': id,
          'aria-expanded': `${open}`,
          'aria-label': `${title}, ${status}`,
        })
        .on('click', AppMessage.ToggledBoardTask({ ...view.scope, task: id }))
        .children(icon(h, 'chevronRight'), h.span.children(title)),
      'member' in state && boardPerson(h, `owner:${id}`, state.member, people, view.selected),
      !shown &&
        state._tag === 'Blocked' &&
        h.p.class('board-note board-reason').children(state.reason),
      shown && taskDetail(h, shown, people, view.selected),
      open &&
        !shown &&
        h.div
          .class('room-loading board-loading')
          .attrs({ role: 'progressbar', 'aria-label': 'Loading the task' }),
    )
}

const sectionNote = (name: OpenLabel, tasks: ReadonlyArray<BoardTaskRow>, people: BoardPeople) =>
  sectionNotes[name] !== undefined &&
  !tasks.some(({ state }) => 'member' in state && people.members.has(state.member))
    ? 'The owner left. Ask a member to take over.'
    : sectionNotes[name]

const label = (h: H, name: OpenLabel, note: string | undefined) =>
  h.li
    .key(`label:${name}`)
    .class('board-heading')
    .attr('role', 'none')
    .children(
      h.h3.class('board-label').children(name),
      note && h.p.class('board-note').children(note),
    )

const finishedToggle = (h: H, scope: BoardView['scope'], count: string, expanded: boolean) =>
  h.li
    .key('finished')
    .class('board-finished-heading')
    .attr('role', 'none')
    .children(
      h.h3.children(
        h.button
          .class('board-finished')
          .attrs({
            type: 'button',
            'data-place': 'finished',
            'aria-expanded': `${expanded}`,
            'aria-label': `Finished, ${count}`,
          })
          .on('click', AppMessage.ToggledFinishedTasks(scope))
          .children(
            icon(h, 'chevronRight'),
            'Finished',
            h.span.class('worker-age').children(count),
          ),
      ),
    )

const olderTasks = (
  h: H,
  scope: BoardView['scope'],
  before: number,
  loading: BoardChoice['loading'],
) =>
  h.li
    .key('older')
    .attr('role', 'none')
    .children(
      h.button
        .class('worker-more')
        .attrs({
          type: 'button',
          'data-place': 'older',
          'aria-disabled': `${loading === 'Loading'}`,
        })
        .on('click', AppMessage.RequestedOlderTasks({ ...scope, before }))
        .children(loading === 'Loading' ? 'Loading…' : 'Show older'),
      loading === 'Failed' &&
        h.p.class('board-note').attr('role', 'alert').children('Could not load older tasks.'),
    )

const taskList = (
  h: H,
  { room, open, finished: page, detail }: OpenedBoard,
  people: BoardPeople,
  key: string,
  choice: BoardChoice | null,
  focusedRow: string | null,
  selected: ThreadId | null,
) => {
  const scope = { key, room }
  const { task: opened, finished, older, loading } = boardChoice(choice, scope)
  const rows: Rows = { view: { scope, selected }, people, task: opened, detail }
  const { tasks, before } = finishedList(page, older)

  const shown = finished
    ? tasks
    : tasks.filter(({ id }) => id === opened || taskRowKey(id) === focusedRow)

  return h.ul.class('board-tasks').children(
    openSections(open).flatMap(({ label: name, rows: section }) => [
      label(h, name, sectionNote(name, section, people)),
      ...section.map((task) => taskRow(h, rows, task, name)),
    ]),
    tasks.length > 0 &&
      finishedToggle(h, scope, `${tasks.length}${before === undefined ? '' : '+'}`, finished),
    shown.map((task) => taskRow(h, rows, task, taskStates[task.state._tag])),
    finished && before !== undefined && olderTasks(h, scope, before, loading),
  )
}

export const boardTasks = (
  h: H,
  { scope, choice, focusedRow, selected }: BoardView,
  page: OpenedBoard,
  people: BoardPeople,
) =>
  page.open.length + page.finished.tasks.length === 0
    ? h.p
        .class('board-empty')
        .children('No tasks yet. Agents add them here when they split the work.')
    : h.lazy(taskList, page, people, scope.key, choice, focusedRow, selected)
