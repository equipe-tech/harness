import { expect, test } from 'bun:test'

import type { StoppedMember } from '@harness/contracts/board-view'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { HtmlCommand } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import { blankEditor, threadDetail, threadScene, typed } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { button } from './button-locator.fixture.ts'
import { ReturnFocus } from './components/ReturnFocus.ts'
import { apiMember, openPage, releaseRoom, roomId } from './room-posts.fixture.ts'
import { releaseBoard } from './workspace/board-page.fixture.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { PanelWidth } from './workspace/components/PanelFrame.ts'
import { emptyMessage } from './workspace/message-draft.ts'
import { StopTeam } from './workspace/room-commands.ts'
import { roomKey } from './workspace/room-panel.ts'
import { staleMemberStops, teamStopNotice } from './workspace/team-stop.ts'
import { GetThreadLocation } from './workspace/thread-organization.ts'
import { openedChannel } from './workspace/worker-panel.ts'

const { room } = releaseBoard
const running = { ...apiMember, status: 'Running' as const }
const waiting: ThreadSummary = { ...running, waitingFor: ['CI checks'] }
const web = { ...running, id: ThreadId.make('web'), title: 'Web' }

const team = (...threads: ReadonlyArray<ThreadSummary>): Workspace => ({
  preview: false,
  rooms: [{ ...releaseRoom, board: releaseBoard }],
  threads,
})

const shown = (workspace: Workspace, tab: 'Room' | 'Board' = 'Room') =>
  HtmlScene.start(AppNoDeps, { selected: apiMember.id }).given(
    (model) => ({ ...model, workerPanel: openedChannel(model.workerPanel, releaseRoom, tab) }),
    {
      workspace,
      thread: threadDetail(workspace.threads[0] ?? apiMember),
      ...(tab === 'Room' && {
        room: openPage({ room: roomId, posts: [], total: 0, hasOlder: false }),
      }),
    },
  )

const answer = (
  results: ReadonlyArray<readonly [ThreadSummary, StoppedMember['result']]>,
  complete = true,
) => ({
  complete,
  members: results.map(([{ id }, result]) => ({ thread: id, result })),
})

const stop = button('Stop team')
const again = button('Try again')
const status = Locator.inside(Locator.className('team-stop'), HtmlLocator.role('status'))
const idle = { ...apiMember, status: 'Idle' as const }
const idleWeb = { ...idle, id: web.id, title: web.title }

test('the channel offers Stop team in both tabs only while a member works or waits', () => {
  for (const tab of ['Room', 'Board'] as const) {
    shown(team(waiting), tab).expect(stop).toExist()

    shown(team(running), tab).expect(stop).toExist()

    shown(team({ ...apiMember, status: 'Waiting' }), tab)
      .expect(stop)
      .toExist()

    shown(team(idle), tab).expect(stop).toBeAbsent()
  }

  shown({ ...team(running), rooms: [releaseRoom] })
    .expect(stop)
    .toBeAbsent()
})

const returnsFocus = ReturnFocus({ container: '.room-header', target: 'h2' })

const roomEditor = ChipEditor({
  value: emptyMessage,
  readOnly: false,
  acceptsImages: false,
  historyScope: roomKey(releaseRoom),
  autofocus: true,
  openOnlyIfFree: true,
})

const stopping = () =>
  threadScene(team(running, web))(threadDetail(running))
    .expectMount(blankEditor)
    .click(button('Room for Release'))
    .resolve(HtmlCommand.Focus, { found: true })
    .loaded('room', openPage({ room: roomId, posts: [], total: 0, hasOlder: false }))
    .expectMount(PanelWidth({ width: 420 }))
    .expectMount(roomEditor)
    .expectMount(returnsFocus)
    .click(stop)

test('a stop answers at once, asks only once and shows nothing more when everyone stopped', () => {
  stopping()
    .expect(button('Stopping…'))
    .toHaveAttribute('aria-disabled', 'true')
    .keepPending(StopTeam)
    .click(button('Stopping…'))
    .resolve(
      StopTeam,
      answer([
        [running, 'Stopped'],
        [web, 'AlreadyStopped'],
      ]),
    )
    .expectNone()
    .loaded('workspace', team(idle, idleWeb))
    .loaded('runningCommands', [])
    .expect(stop)
    .toBeAbsent()
    .expect(status)
    .toHaveText('Team stopped')
    .expect(again)
    .toBeAbsent()
    .subscription('settled-stops', AppMessage.SettledStops())
    .expect(status)
    .toHaveText('Team stopped')
    .loaded('workspace', team(running, idleWeb))
    .expectMount(returnsFocus)
    .subscription('settled-stops', AppMessage.SettledStops())
    .expect(status)
    .toHaveText('')
})

test('a member that the user wrote to again is not a failure', () => {
  stopping()
    .resolve(
      StopTeam,
      answer([
        [running, 'Continued'],
        [web, 'Stopped'],
      ]),
    )
    .expect(status)
    .toHaveText('')
    .expect(again)
    .toBeAbsent()
    .expect(stop)
    .toExist()
})

test('only the members that still work without a confirmed stop are named, and the stop repeats', () => {
  stopping()
    .resolve(
      StopTeam,
      answer([
        [running, 'Unconfirmed'],
        [web, 'Unconfirmed'],
      ]),
    )
    .expect(status)
    .toHaveText('Could not confirm that API and Web stopped.')
    .expectMount(returnsFocus)
    .loaded('runningCommands', [])
    .loaded('workspace', team(running, idleWeb))
    .subscription('settled-stops', AppMessage.SettledStops())
    .expect(status)
    .toHaveText('Could not confirm that API stopped.')
    .loaded('workspace', team(running, web))
    .expect(status)
    .toHaveText('Could not confirm that API stopped.')
    .click(again)
    .expect(again)
    .toBeAbsent()
    .resolve(StopTeam, answer([[running, 'Stopped']]))
    .expectMount(returnsFocus)
    .loaded('workspace', team(idle, idleWeb))
    .expect(status)
    .toHaveText('Team stopped')
})

test('a stop names up to three members and counts the others after two', () => {
  const members = ['API', 'Web', 'Docs', 'Tests'].map((title) => ({
    ...running,
    id: ThreadId.make(title),
    title,
  }))

  const notice = (count: number) =>
    teamStopNotice(
      {
        room,
        sending: false,
        failure: null,
        unconfirmed: members.slice(0, count).map(({ id }) => id),
        complete: true,
        stopped: 'No',
      },
      members,
    )

  expect([1, 2, 3, 4].map(notice)).toEqual([
    'Could not confirm that API stopped.',
    'Could not confirm that API and Web stopped.',
    'Could not confirm that API, Web and Docs stopped.',
    'Could not confirm that API, Web and 2 others stopped.',
  ])
})

test('an incomplete stop can be repeated even when nobody works', () => {
  stopping()
    .resolve(
      StopTeam,
      answer(
        [
          [running, 'Stopped'],
          [web, 'Stopped'],
        ],
        false,
      ),
    )
    .loaded('workspace', team(idle, idleWeb))
    .expect(status)
    .toHaveText('Some agents may still start.')
    .expect(again)
    .toExist()
})

test('a stop without an answer never claims that the team stopped', () => {
  stopping()
    .fail(StopTeam, new WorkspaceError({ reason: 'Unavailable' }))
    .expect(status)
    .toHaveText('Could not confirm that the team stopped.')
    .expect(again)
    .toExist()
    .expectMount(returnsFocus)
    .loaded('workspace', team(idle, idleWeb))
    .loaded('runningCommands', [])
    .subscription('settled-stops', AppMessage.SettledStops())
    .loaded('workspace', team(running, idleWeb))
    .expect(status)
    .toHaveText('')
    .expect(stop)
    .toExist()
})

const left = Locator.className('running-commands')

test('commands that outlive the stop are counted until they end, and lead to where they can be stopped', () => {
  stopping()
    .resolve(
      StopTeam,
      answer([
        [running, 'Stopped'],
        [web, 'Stopped'],
      ]),
    )
    .loaded('workspace', team(idle, idleWeb))
    .loaded('runningCommands', [
      { thread: apiMember.id, running: 1 },
      { thread: web.id, running: 2 },
    ])
    .expect(left)
    .toHaveText(/3 background commands are still running/u)
    .loaded('runningCommands', [{ thread: web.id, running: 1 }])
    .expect(left)
    .toHaveText(/1 background command is still running/u)
    .loaded('runningCommands', [])
    .expect(left)
    .toBeAbsent()

  const view = Story.start(AppNoDeps, { selected: apiMember.id })
    .loaded('workspace', team(idle, idleWeb))
    .loaded('thread', threadDetail(idle))
    .send(AppMessage.OpenedMemberCommands({ id: web.id }))

  expect(view.model).toMatchObject({ selected: web.id, workerPanel: { tray: 'Commands' } })
})

const direct = (thread: ThreadSummary, workspace = team(thread), runId?: RunId) =>
  threadScene(workspace)({ ...threadDetail(thread), ...(runId && { runId }) }).expectMount(
    blankEditor,
  )

const stopRun = button('Stop run')

test('only a member of a team with a Board can be stopped while it waits', () => {
  direct(waiting, { ...team(waiting), rooms: [releaseRoom] })
    .expect(stopRun)
    .toBeAbsent()

  const asked = direct(waiting).click(stopRun)

  asked.expect(button('Stopping run')).toBeDisabled()

  expect(asked.pending.at(-1)?.command.args).toEqual({ ...releaseRoom, room, member: apiMember.id })

  asked
    .resolve(StopTeam, answer([[waiting, 'Stopped']]))
    .loaded('workspace', team(idle))
    .loaded('thread', threadDetail(idle))
    .expect(button('Stopping run'))
    .toBeAbsent()
    .mounted(ChipEditor, typed('Go on'))
    .expect(button('Send message'))
    .toBeEnabled()
})

test('a failed member stop says why until the member is no longer working', () => {
  const failure = Locator.text('Could not stop the run. Try again.')

  direct(waiting)
    .click(stopRun)
    .fail(StopTeam, new WorkspaceError({ reason: 'Unauthorized' }))
    .expect(Locator.text('Unlock Harness again to stop the run.'))
    .toExist()
    .click(stopRun)
    .resolve(StopTeam, answer([[waiting, 'Unconfirmed']]))
    .expect(failure)
    .toExist()
    .loaded('workspace', team(running))
    .loaded('thread', { ...threadDetail(running), runId: RunId.make('woken') })
    .expect(failure)
    .toExist()
    .loaded('workspace', team(idle))
    .loaded('thread', threadDetail(idle))
    .subscription('settled-stops', AppMessage.SettledStops())
    .expect(failure)
    .toBeAbsent()
    .loaded('workspace', team(waiting))
    .loaded('thread', threadDetail(waiting))
    .expect(failure)
    .toBeAbsent()
    .expect(stopRun)
    .toBeEnabled()
})

test('the error of a member stop is stale only once the member no longer works', () => {
  const stops = { [apiMember.id]: { runId: null, sending: false, error: 'Unavailable' as const } }

  expect(staleMemberStops(stops, [waiting])).toEqual([])
  expect(staleMemberStops(stops, [running])).toEqual([])
  expect(staleMemberStops(stops, [idle])).toEqual([apiMember.id])
  expect(staleMemberStops(stops, [])).toEqual([apiMember.id])
})

const waitingStory = () =>
  Story.start(AppNoDeps, { selected: apiMember.id })
    .loaded('workspace', team(waiting))
    .loaded('thread', threadDetail(waiting))

const memberStop = StopTeam.make({ ...releaseRoom, room, member: apiMember.id })

test('the slash command and the command palette stop a member that only waits', () => {
  waitingStory()
    .send(
      AppMessage.EditedDraft({
        id: apiMember.id,
        message: { text: '/stop', mentions: [] },
        caret: { start: 5, end: 5 },
        rejected: [],
      }),
    )
    .keepPending('skills')
    .send(AppMessage.RanCommand({ id: apiMember.id, name: 'stop', clicked: true }))
    .expectExact(memberStop)

  waitingStory()
    .send(AppMessage.ToggledPalette())
    .resolve(GetThreadLocation, { path: '/work', branch: 'main' })
    .keepPending('savedProjects')
    .send(AppMessage.EditedPaletteQuery({ query: 'stop run' }))
    .send(AppMessage.PickedPaletteEntry({ key: 'command:Stop run:api' }))
    .resolve(HtmlCommand.WaitForPaint, undefined)
    .expectExact(memberStop)
})

test('a member with an open run keeps the ordinary Stop', () => {
  const runId = RunId.make('run')
  const asked = direct(running, team(running), runId).click(stopRun)

  expect(asked.pending.at(-1)?.command.args).toEqual({ id: apiMember.id, runId })
})
