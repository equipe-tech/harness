import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { RoomError, RoomId } from '@harness/contracts/room'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { Workspace } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import { FocusMovedRow } from './app-room-loss.ts'
import { issued, threadDetail, threadSummary } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { button } from './button-locator.fixture.ts'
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

const sceneOf = (view: ReturnType<typeof story>, reconnecting?: true) =>
  HtmlScene.start(AppNoDeps, { selected: notes.id }).given(() => view.model, {
    workspace: { ...workspace, ...(reconnecting && { reconnecting }) },
    thread: threadDetail(notes),
  })

const shown = (view: ReturnType<typeof story>) => sceneOf(view).expect(dialog)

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

test('the confirm button waits for the readers and the connection, and says what it does', () => {
  const view = story().send(AppMessage.DroppedThreads(drop))
  const add = button('Add to group')

  sceneOf(view).expect(add).toHaveAttribute('aria-disabled', 'true')

  view.resolve(ReadTeam, read)

  sceneOf(view)
    .expect(add)
    .toHaveAttribute('aria-disabled', 'false')
    .expect(add)
    .toHaveAttribute('aria-description', false)

  sceneOf(view, true)
    .expect(add)
    .toHaveAttribute('aria-disabled', 'true')
    .expect(add)
    .toHaveAttribute('aria-description', 'Waiting for the connection')
    .expect(button('Cancel'))
    .toBeEnabled()

  view.send(AppMessage.ConfirmedTeamPrompt({ sequence: view.model.groupSequence }))

  sceneOf(view)
    .expect(button('Adding…'))
    .toHaveAttribute('aria-busy', 'true')
    .expect(button('Cancel'))
    .toBeDisabled()

  const unread = story()
    .send(ungroup)
    .fail(ReadTeam, new WorkspaceError({ reason: 'ServerOutdated' }))

  sceneOf(unread)
    .expect(dialog)
    .toHaveText(/The Harness server is older than this page\. Update it, then try again\./u)
    .expect(button('Try again'))
    .toHaveAttribute('aria-disabled', 'false')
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

const resumes = ['waiting-restores', AppMessage.ResumedRestores()] as const

const docs = { id: 'docs', name: 'Docs' }
const guide = { ...old, id: ThreadId.make('guide'), title: 'Guide', group: docs }
const writer = { ...api, id: ThreadId.make('writer'), title: 'Writer', group: docs }

const twoTeams: Workspace = {
  ...workspace,
  threads: [...workspace.threads, guide, writer],
  rooms: [
    ...(workspace.rooms ?? []),
    {
      project,
      group: docs.id,
      board: { room: RoomId.make('docs-room'), member: writer.id, attention: [] },
    },
  ],
}

test('a restore waits for the change that is still open instead of replacing it', () => {
  const restore = AppMessage.RequestedUnarchive({ id: old.id })
  const plain = { ...drop, group: 'plain' }
  const plainThread = { ...api, id: ThreadId.make('plain'), group: { id: 'plain', name: 'Plain' } }

  const view = story()
    .loaded('workspace', { ...workspace, threads: [...workspace.threads, plainThread] })
    .send(AppMessage.DroppedThreads(plain))
    .keepPending(ChangeThreadGroup)
    .send(restore)

  expect(view.model).toMatchObject({
    groupPending: true,
    rooms: { team: null, restores: [old.id] },
  })

  view.fail(ChangeThreadGroup, new WorkspaceError({ reason: 'Unavailable' }))

  expect(view.model).toMatchObject({ groupPending: false, groupError: 'Unavailable' })

  view.subscription(...resumes).expectExact(reading)

  expect(view.model.rooms).toMatchObject({ restores: [], team: { target } })
})

test('undoing an archive across two teams asks once for each team', () => {
  const view = story()
    .loaded('workspace', twoTeams)
    .send(AppMessage.RequestedUnarchive({ id: old.id }))
    .resolve(ReadTeam, read)
    .send(AppMessage.RequestedUnarchive({ id: guide.id }))

  view
    .send(AppMessage.ClosedTeamPrompt({ sequence: view.model.groupSequence }))
    .resolve(FocusMovedRow, Component.noop)
    .subscription(...resumes)
    .expectExact(issued(ReadTeam.make({ target: { project, group: docs.id }, lost: [] })))
})

test('a message to an archived member opens the question and keeps the draft', () => {
  const inputId = InputId.make('late')
  const rejected = AppMessage.RejectedDraft({ id: old.id, inputId, reason: 'Archived' })

  story().send(rejected).expectExact(reading)

  story()
    .loaded('workspace', { ...workspace, rooms: [] })
    .send(rejected)
    .expectExact()
})

test('the last thread of a team cannot be moved out, and the message says what to do', () => {
  const only = { ...workspace, threads: [api, notes] }

  const remove = AppMessage.DroppedThreads({
    project,
    group: null,
    expectedMemberships: [{ thread: api.id, group: release.id }],
  })

  const view = story().loaded('workspace', only).send(remove).expectExact()

  expect(view.model).toMatchObject({ groupError: 'LastOfTeam', rooms: { team: null, loss: null } })
})

test('an answer that arrives while the page reconnects is kept for the confirmation', () => {
  const view = story()
    .send(AppMessage.DroppedThreads(drop))
    .loaded('workspace', { ...workspace, reconnecting: true })
    .resolve(ReadTeam, read)
    .loaded('workspace', workspace)

  view
    .send(AppMessage.ConfirmedTeamPrompt({ sequence: view.model.groupSequence }))
    .expectExact(adding(confirmsTeam))
})
