import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { run } from './app-play.test-utils.ts'
import { button } from './button-locator.fixture.ts'
import {
  answered,
  parentId,
  parentRun,
  parentThread,
  sideChatServer,
} from './side-chats.test-utils.ts'

const taskList: NonNullable<ThreadDetail['taskList']> = {
  runId: parentRun,
  steps: [
    { text: 'Read the job', status: 'Completed', durationMs: 12_000 },
    { text: 'Move the rounding', status: 'InProgress' },
    { text: 'Run the tests', status: 'Pending' },
  ],
}

const planned: ThreadDetail = { ...parentThread, runId: parentRun, taskList }

const withoutRun = ({ runId: _, ...thread }: ThreadDetail): ThreadDetail => thread

const pill = button('Tasks, 1 of 3 completed: Move the rounding')
const section = HtmlLocator.role('region', { name: 'Tasks' })
const list = HtmlLocator.role('list', { name: 'Tasks' })
const sideChats = HtmlLocator.role('region', { name: 'Side chats' })
const openPanel = button('Open the environment panel')

const opened = (threads: ReadonlyArray<ThreadDetail>) =>
  Effect.gen(function* () {
    const server = yield* sideChatServer(threads)

    const play = yield* HtmlPlay.make(server.app(KeyValueStore.layerMemory), { selected: parentId })

    return { ...server, play }
  })

test('the composer shows the current step of a live run and opens the whole list', () =>
  run(
    Effect.gen(function* () {
      const { play, edit } = yield* opened([planned])

      yield* play.click(pill)

      yield* play.expect(list).toHaveText(/Read the job.*12s.*Move the rounding.*Run the tests/u)

      yield* edit(parentId, (thread) => ({
        ...thread,
        sequence: thread.sequence + 1,
        taskList: {
          ...taskList,
          steps: taskList.steps.map((step) => ({ ...step, status: 'Completed' as const })),
        },
      }))

      yield* play.expect(button('Tasks, 3 of 3 completed: All done')).toExist()

      yield* edit(parentId, (thread) => withoutRun(answered(thread, 'Done.')))

      yield* play.expect(button(/^Tasks, /u)).toBeAbsent()
    }),
  ))

test('the overview replaces the composer pill and keeps the open list of an ended run', () =>
  run(
    Effect.gen(function* () {
      const { play, edit } = yield* opened([planned])

      yield* play.click(openPanel)

      yield* play.expect(pill).toBeAbsent()

      yield* play.expect(section).toHaveText(/Running: Move the rounding/u)

      yield* play.expect(Locator.inside(section, Locator.text('Read the job'))).toBeAbsent()

      yield* play.click(button('Expand tasks, 1 of 3 completed'))

      yield* play.expect(section).toHaveText(/Completed: Read the job/u)

      yield* edit(parentId, (thread) => withoutRun(answered(thread, 'Stopped here.')))

      yield* play.expect(section).toHaveText(/Pending: Move the rounding/u)
    }),
  ))

const child: ThreadDetail = {
  ...withoutRun(parentThread),
  id: ThreadId.make('child'),
  title: 'Round the totals',
  coordinator: parentId,
  status: 'Idle',
  taskList,
}

test('a worker keeps its list in its header after its run ends', () =>
  run(
    Effect.gen(function* () {
      const { play } = yield* opened([{ ...parentThread, workers: [child.id] }, child])

      yield* play.click(openPanel)

      yield* play.click(button(/^Round the totals/u))

      yield* play.expect(pill).toExist()
    }),
  ))

test('a side chat keeps its list above its own composer after its run ends', () =>
  run(
    Effect.gen(function* () {
      const side: ThreadDetail = { ...child, sideChat: { access: 'ReadOnly' } }
      const { play } = yield* opened([parentThread, side])

      yield* play.click(openPanel)

      yield* play.click(button(/^Side chats/u))

      yield* play.click(Locator.inside(sideChats, button(/Round the totals/u)))

      yield* play.expect(Locator.inside(sideChats, pill)).toExist()
    }),
  ))
