import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { RoomError, RoomId } from '@harness/contracts/room'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { Workspace } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import { issued, threadDetail, threadSummary } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { workspaceHttp, workspaceRequests } from './workspace-rpc.test-utils.ts'
import { ChangeThreadGroup } from './workspace/change-thread-group.ts'
import { UnarchiveThread } from './workspace/components/ThreadArchive.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { ReadTeam, RestoreMembers } from './workspace/room-commands.ts'
import { WorkspaceClient } from './workspace/services/WorkspaceClient.ts'

const project = '/work'
const release = { id: 'release', name: 'Release' }
const target = { project, group: release.id }
const room = RoomId.make('board-room')

const api = threadSummary({ id: ThreadId.make('api'), title: 'API', project, group: release })
const web = { ...api, id: ThreadId.make('web'), title: 'Web', status: 'Running' as const }
const old = { ...api, id: ThreadId.make('old'), title: 'Old review', archivedAt: 1 }
const notes = threadSummary({ id: ThreadId.make('notes'), title: 'Notes', project })

const workspace: Workspace = {
  preview: false,
  threads: [api, web, old, notes],
  rooms: [{ ...target, board: { room, member: api.id, attention: [] } }],
}

const audience = {
  room,
  readers: [
    { thread: api.id, title: 'API' },
    { thread: web.id, title: 'Web' },
  ],
  posts: 3,
  openTasks: 2,
  reports: 0,
}

const confirmsTeam = { room, readers: [api.id, web.id] }
const read = { audience, lost: [] }
const reading = issued(ReadTeam.make({ target, lost: [] }))

const drop = {
  project,
  group: release.id,
  expectedMemberships: [{ thread: notes.id, group: null }],
}

const adding = (confirmed: typeof confirmsTeam) =>
  issued(
    ChangeThreadGroup.make({
      request: { ...drop, action: 'add', threads: [notes.id], confirmsTeam: confirmed },
    }),
  )

const ungroup = AppMessage.PickedGroupAction({ ...target, action: 'Ungroup' })

const story = () =>
  Story.start(AppNoDeps, { selected: notes.id })
    .loaded('workspace', workspace)
    .loaded('thread', threadDetail(notes))

const dialog = HtmlLocator.role('alertdialog')

const shown = (view: ReturnType<typeof story>) =>
  HtmlScene.start(AppNoDeps, { selected: notes.id })
    .given(() => view.model, { workspace, thread: threadDetail(notes) })
    .expect(dialog)

test('deleting a group with a Board says what goes and stays, and names who did not stop', () => {
  const view = story().send(ungroup).expectExact(reading).resolve(ReadTeam, read)

  shown(view).toHaveText(
    /room with 3 posts are deleted\. 2 tasks are still open.*3 threads keep.*1 archived.*stopped first/u,
  )

  const sequence = view.model.groupSequence

  view
    .send(AppMessage.ConfirmedTeamPrompt({ sequence }))
    .expectExact(
      issued(
        ChangeThreadGroup.make({
          request: {
            ...target,
            action: 'ungroup',
            name: 'Release',
            threads: [api.id, web.id, old.id],
            confirmsTeam,
          },
        }),
      ),
    )
    .keepPending(ChangeThreadGroup)
    .send(AppMessage.ClosedTeamPrompt({ sequence }))
    .fail(ChangeThreadGroup, new RoomError({ reason: 'Working', threads: [web.id] }))

  shown(view).toHaveText(/Could not confirm that Web stopped, so nothing was deleted/u)

  expect(view.model.rooms.team).toMatchObject({ sending: false })
})

test('an added thread moves only after the user confirms the readers that the server still has', () => {
  const view = story().send(AppMessage.DroppedThreads(drop)).expectExact(reading)
  const first = view.model.groupSequence

  view
    .keepPending(ReadTeam)
    .send(AppMessage.ConfirmedTeamPrompt({ sequence: first }))
    .expectExact(reading)
    .resolve(ReadTeam, read)

  shown(view).toHaveText(
    /Add "Notes" to "Release"\?.*everything already written.*conversation stays private.*In the group now: API and Web/u,
  )

  view
    .send(AppMessage.ConfirmedTeamPrompt({ sequence: first }))
    .expectExact(adding(confirmsTeam))
    .fail(ChangeThreadGroup, new RoomError({ reason: 'Changed' }))
    .keepPending(reading)
    .send(AppMessage.ConfirmedTeamPrompt({ sequence: first }))
    .expectExact(reading)
    .resolve(ReadTeam, {
      ...read,
      audience: { ...audience, readers: audience.readers.slice(0, 1) },
    })

  shown(view).toHaveText(/The group changed\. Check it, then confirm again/u)

  expect(view.model.threadChanges).toEqual([])

  view
    .send(AppMessage.ConfirmedTeamPrompt({ sequence: view.model.groupSequence }))
    .expectExact(adding({ ...confirmsTeam, readers: [api.id] }))
    .resolve(ChangeThreadGroup, { project, groups: [] })

  expect(view.model.rooms.team).toBeNull()
})

test('an archived member asks before it returns, also when only the server knows the Board', () => {
  const restore = AppMessage.RequestedUnarchive({ id: old.id })
  const restoring = issued(RestoreMembers.make({ threads: [old.id], confirmsTeam }))

  const view = story().send(restore).expectExact(reading).resolve(ReadTeam, read)

  shown(view).toHaveText(/Bring "Old review" back to "Release"\?.*not get back a task/u)

  view
    .send(AppMessage.ConfirmedTeamPrompt({ sequence: view.model.groupSequence }))
    .expectExact(restoring)

  const unknown = story()
    .loaded('workspace', { ...workspace, rooms: [] })
    .send(restore)
    .fail(UnarchiveThread, new WorkspaceError({ reason: 'InvalidSettings' }))
    .resolve(RememberThread, undefined)
    .keepPending('thread')
    .keepPending('recentThread')
    .expectExact(reading)
    .resolve(ReadTeam, read)

  unknown
    .send(AppMessage.ConfirmedTeamPrompt({ sequence: unknown.model.groupSequence }))
    .expectExact(restoring)
})

test('each member restored by one confirmation counts as a reader of the next', async () => {
  const requests = workspaceRequests('UnarchiveThread')
  const received: Array<ReadonlyArray<ThreadId> | undefined> = []

  const commands = RestoreMembers.layer.pipe(
    Layer.provide(WorkspaceClient.layer),
    Layer.provide(workspaceHttp(requests)),
    Layer.provide(
      requests.toLayer({
        UnarchiveThread: (request) =>
          Effect.sync(() => {
            received.push(request.confirmsTeam?.readers)

            return 1
          }),
      }),
    ),
  )

  await RestoreMembers.make({ threads: [old.id, notes.id], confirmsTeam }).effect.pipe(
    Effect.provide(commands),
    Effect.scoped,
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(received).toEqual([
    [api.id, web.id],
    [api.id, web.id, old.id],
  ])
})
