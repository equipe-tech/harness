import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import { RoomError, RoomId } from '@harness/contracts/room'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'
import { Story } from 'effect/ui/testing'

import { escapeMessage } from './app-escape.ts'
import { QuestionForm } from './app-question.ts'
import { blankEditor, issued, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { asking } from './App.room-questions.fixture.ts'
import { AppNoDeps } from './App.ts'
import { button } from './button-locator.fixture.ts'
import { defaultPreferences } from './settings/preferences.ts'
import { workspaceHttp, workspaceRequests } from './workspace-rpc.test-utils.ts'
import { ChangeThreadGroup } from './workspace/change-thread-group.ts'
import { sidebarDrag } from './workspace/components/SidebarDrag.ts'
import { CountLostPosts } from './workspace/room-commands.ts'
import { WorkspaceClient } from './workspace/services/WorkspaceClient.ts'
import { GetThreadLocation } from './workspace/thread-organization.ts'
import { PlaceThreads } from './workspace/thread-placement.ts'

const project = '/service'

const api: ThreadSummary = {
  id: ThreadId.make('a'),
  title: 'Backend',
  project,
  projectName: 'Service',
  group: { id: 'api', name: 'API' },
  status: 'Idle',
  provider: 'Codex',
  lastActivityAt: null,
}

const web = { ...api, id: ThreadId.make('b'), title: 'Frontend', group: { id: 'web', name: 'Web' } }
const threads = [api, web]

const workspace = {
  preview: false,
  threads,
  rooms: [
    { project, group: 'api' },
    { project, group: 'web' },
  ],
}

const drop = {
  project,
  group: 'web',
  expectedMemberships: [{ thread: api.id, group: 'api' }],
}

const placement = { ...drop, anchor: web.id, side: 'Below' } satisfies Parameters<
  typeof PlaceThreads.make
>[0]

const drag = sidebarDrag(threads, null, AppMessage.DroppedThreads)
const room = RoomId.make('billing')
const webRoom = RoomId.make('other')

const counts = (posts: number | null) => [
  { group: 'api', name: 'API', room: posts === null ? null : room, posts },
]

const count = issued(CountLostPosts.make({ project, rooms: counts(null) }))
const dialog = HtmlLocator.role('alertdialog')
const changed = new RoomError({ reason: 'Changed' })
const unavailable = new WorkspaceError({ reason: 'Unavailable' })
const scene = () => threadScene(workspace)(threadDetail(api)).expectMount(blankEditor)

const story = (listing = workspace) =>
  Story.start(AppNoDeps, { selected: api.id })
    .loaded('workspace', listing)
    .loaded('thread', threadDetail(api))

const place = (sequence: number) =>
  issued(
    PlaceThreads.make({
      ...placement,
      deletesRooms: [{ group: 'api', room, sequence }],
    }),
  )

test('a row drop waits for the displayed count, rolls back Changed and asks again before moving', () => {
  const confirm = button('Move and delete room')

  scene()
    .mounted(drag, drop)
    .keepPending(count)
    .expectMount(drag)
    .click(button('Cancel'))
    .resolve(count, counts(0))
    .expectExact()
    .mounted(drag, { ...drop, place: { anchor: web.id, side: 'Below' } })
    .expectExact(count)
    .expect(button('API, 1 thread'))
    .toExist()
    .expect(dialog)
    .toBeAbsent()
    .resolve(CountLostPosts, counts(3))
    .expectExact()
    .expect(dialog)
    .toHaveText(/"API".*all 3 posts/u)
    .expect(button('API, 1 thread'))
    .toExist()
    .click(confirm)
    .expectExact(place(3))
    .expect(button('Web, 2 threads'))
    .toExist()
    .expect(confirm)
    .toHaveAttribute('aria-disabled', 'true')
    .fail(PlaceThreads, changed)
    .expectExact(count)
    .expect(button('API, 1 thread'))
    .toExist()
    .expect(confirm)
    .toHaveAttribute('aria-disabled', 'true')
    .resolve(CountLostPosts, counts(4))
    .expect(dialog)
    .toHaveText(/all 4 posts.*New posts arrived/u)
    .click(confirm)
    .expectExact(place(4))
    .resolve(PlaceThreads, [{ thread: api.id, position: 5 }])
    .expect(dialog)
    .toBeAbsent()
    .expect(button('Web, 2 threads'))
    .toExist()
})

test('a heading drop sends zero for an empty room and restores the row on the first intervening post', () => {
  scene()
    .mounted(drag, drop)
    .resolve(count, counts(0))
    .expect(dialog)
    .toBeAbsent()
    .expectExact(
      issued(
        ChangeThreadGroup.make({
          request: {
            ...drop,
            action: 'add',
            threads: [api.id],
            deletesRooms: [{ group: 'api', room, sequence: 0 }],
          },
        }),
      ),
    )
    .expect(button('Web, 2 threads'))
    .toExist()
    .fail(ChangeThreadGroup, changed)
    .expect(button('API, 1 thread'))
    .toExist()
    .resolve(count, counts(1))
    .expectMount(drag)
    .expect(dialog)
    .toHaveText(/only post.*New posts arrived/u)
    .click(button('Move and delete room'))
    .fail(ChangeThreadGroup, unavailable)
    .expect(dialog)
    .toBeAbsent()
    .expect(button('API, 1 thread'))
    .toExist()
    .expect(HtmlLocator.role('alert'))
    .toHaveText(/Could not update this group/u)
})

test('a late count and stale approvals never authorize a later edit of the same group', () => {
  const view = story().send(AppMessage.DroppedThreads(drop)).keepPending(count)
  const sequence = view.model.groupSequence

  view
    .send(AppMessage.PickedRowGroup({ id: api.id, action: 'Remove' }))
    .send(AppMessage.DroppedThreads({ ...drop, place: { anchor: web.id, side: 'Below' } }))
    .expectExact(count)
    .send(AppMessage.ClosedRoomLoss({ sequence }))
    .send(AppMessage.PickedRowGroup({ id: api.id, action: 'Remove' }))
    .keepPending(count)
    .send(AppMessage.FailedLostPosts({ sequence }))
    .resolve(CountLostPosts, counts(2))
    .expectExact(count)

  expect(view.model.rooms.loss?.rooms).toEqual(counts(null))

  view
    .resolve(CountLostPosts, counts(7))
    .send(AppMessage.ConfirmedRoomLoss({ sequence }))
    .send(AppMessage.ClosedRoomLoss({ sequence }))
    .expectExact()

  expect(view.model.rooms.loss?.rooms).toEqual(counts(7))

  const confirm = AppMessage.ConfirmedRoomLoss({ sequence: view.model.groupSequence })

  view
    .loaded('workspace', { ...workspace, reconnecting: true })
    .send(confirm)
    .expectExact()

  expect(view.model.rooms.loss?.rooms).toEqual(counts(7))

  view
    .loaded('workspace', workspace)
    .send(confirm)
    .expectExact(
      issued(
        ChangeThreadGroup.make({
          request: {
            project,
            action: 'remove',
            threads: [api.id],
            expectedMemberships: drop.expectedMemberships,
            deletesRooms: [{ group: 'api', room, sequence: 7 }],
          },
        }),
      ),
    )
})

test('Escape closes a higher palette first, then cancels a count without clearing the selection or stopping the run', () => {
  const running = {
    ...threadDetail(api),
    status: 'Running',
    runId: RunId.make('run'),
  } satisfies ReturnType<typeof threadDetail>

  const view = Story.start(AppNoDeps, {
    selected: api.id,
    initialPreferences: { ...defaultPreferences, escapeStopsRun: true },
  })
    .loaded('workspace', workspace)
    .loaded('thread', running)
    .send(AppMessage.PickedSelection({ id: api.id, mode: 'Toggle' }))
    .send(AppMessage.RequestedSelectionGroup({ action: 'Remove' }))
    .keepPending(count)
    .send(AppMessage.ToggledPalette())
    .loaded('savedProjects', [])
    .resolve(GetThreadLocation, { path: project, branch: 'main' })

  expect(escapeMessage(view.model, running)).toBeUndefined()

  view.send(AppMessage.ClosedPalette())

  const escape = escapeMessage(view.model, running)

  expect(escape).toEqual({ _tag: 'ClosedRoomLoss', sequence: view.model.groupSequence })

  if (!escape) {
    throw new Error('Expected Escape to cancel the count')
  }

  view.send(escape).resolve(CountLostPosts, counts(0)).expectExact()

  expect(view.model.rooms.loss).toBeNull()
  expect(view.model.selection?.expectedMemberships).toEqual(drop.expectedMemberships)
})

test('closing a room loss dialog with a hidden sidebar returns to the thread question', () => {
  const thread = { ...asking('Backend', 1), ...api, status: 'Waiting' } satisfies ReturnType<
    typeof asking
  >

  const view = Story.start(AppNoDeps, { selected: api.id })
    .loaded('workspace', { ...workspace, threads: [thread, web] })
    .loaded('thread', thread)
    .send(AppMessage.PickedSelection({ id: api.id, mode: 'Toggle' }))
    .send(AppMessage.RequestedSelectionGroup({ action: 'Remove' }))
    .resolve(CountLostPosts, counts(1))
    .send(AppMessage.ToggledRail())

  view.send(AppMessage.ClosedRoomLoss({ sequence: view.model.groupSequence }))

  expect(view.pending.at(-1)?.command.args).toEqual({ ref: QuestionForm })
})

test('a failed count blocks the edit and allows a new attempt', () => {
  const view = story().send(AppMessage.DroppedThreads(drop)).fail(count, unavailable).expectExact()

  expect(view.model.threadChanges).toEqual([])
  expect(view.model.groupError).toBe('RoomCheck')

  view.send(AppMessage.DroppedThreads(drop)).expectExact(count)
})

test('one confirmation covers every room lost to a new group, including an empty one', () => {
  scene()
    .click(button('Select Backend'))
    .click(button('Select Frontend'))
    .childEmit(Menu, 'selection-options', MenuEvents.Picked({ value: 'Create' }))
    .type(HtmlLocator.label('Group name'), 'Ship')
    .click(button('Create group'))
    .resolve(CountLostPosts, [...counts(2), { group: 'web', name: 'Web', room: webRoom, posts: 0 }])
    .expect(dialog)
    .toHaveText(/"API", 2 posts.*"Web", 0 posts/u)
    .click(button('Create group and delete 2 rooms'))
    .expectExact(
      issued(
        ChangeThreadGroup.make({
          request: {
            project,
            action: 'create',
            name: 'Ship',
            threads: [api.id, web.id],
            expectedMemberships: [...drop.expectedMemberships, { thread: web.id, group: 'web' }],
            deletesRooms: [
              { group: 'api', room, sequence: 2 },
              { group: 'web', room: webRoom, sequence: 0 },
            ],
          },
        }),
      ),
    )
})

test('ungroup confirms once including archived threads, keeping the usual panel only for an empty room', () => {
  const old = { ...api, id: ThreadId.make('old'), archivedAt: 1 }

  const ungroup = (posts: number) =>
    threadScene({ ...workspace, threads: [...threads, old] })(threadDetail(api))
      .expectMount(blankEditor)
      .childEmit(Menu, 'group-options-["/service","api"]', MenuEvents.Picked({ value: 'Ungroup' }))
      .resolve(count, counts(posts))

  const edit = (sequence: number) =>
    issued(
      ChangeThreadGroup.make({
        request: {
          project,
          action: 'ungroup',
          group: 'api',
          name: 'API',
          threads: [api.id, old.id],
          deletesRooms: [{ group: 'api', room, sequence }],
        },
      }),
    )

  ungroup(5)
    .expect(button('Confirm ungroup'))
    .toBeAbsent()
    .expect(dialog)
    .toHaveText(/all 5 posts.*All 2 threads/u)
    .click(button('Ungroup and delete room'))
    .expectExact(edit(5))

  ungroup(0)
    .expect(dialog)
    .toBeAbsent()
    .expectExact()
    .click(button('Confirm ungroup'))
    .expectExact(edit(0))
})

test('offline ungroup reports the same sidebar error for an empty room and no room', () => {
  const ungroup = AppMessage.PickedGroupAction({ project, group: 'api', action: 'Ungroup' })
  const withoutRoom = { ...workspace, rooms: [] }

  const plain = story(withoutRoom)
    .send(ungroup)
    .loaded('workspace', { ...withoutRoom, reconnecting: true })
    .send(AppMessage.SubmittedGroup())
    .expectExact()

  expect(plain.model.groupError).toBe('Unavailable')

  const empty = story().send(ungroup).resolve(count, counts(0))

  empty
    .loaded('workspace', { ...workspace, reconnecting: true })
    .send(AppMessage.ConfirmedRoomLoss({ sequence: empty.model.groupSequence }))
    .expectExact()

  expect(empty.model.groupError).toBe('Unavailable')
  expect(empty.model.rooms.loss).toBeNull()
})

test('ungroup waits for the workspace to reconnect and asks again if the post count changed', () => {
  const confirm = button('Ungroup and delete room')

  scene()
    .childEmit(Menu, 'group-options-["/service","api"]', MenuEvents.Picked({ value: 'Ungroup' }))
    .resolve(count, counts(1))
    .loaded('workspace', { ...workspace, reconnecting: true })
    .expect(confirm)
    .toHaveAttribute('aria-disabled', 'true')
    .expect(confirm)
    .toHaveAttribute('aria-description', 'Waiting for the connection')
    .click(confirm)
    .expectIgnored()
    .expect(button('Cancel'))
    .toBeDisabled(false)
    .loaded('workspace', workspace)
    .expect(confirm)
    .toHaveAttribute('aria-disabled', 'false')
    .expect(confirm)
    .toHaveAttribute('aria-description', false)
    .click(confirm)
    .fail(ChangeThreadGroup, changed)
    .expectExact(count)
    .resolve(count, counts(2))
    .expect(dialog)
    .toHaveText(/all 2 posts.*New posts arrived/u)
})

test('both write commands preserve the server’s Changed refusal', async () => {
  const requests = workspaceRequests('EditThreadGroup', 'PlaceThreads')

  const commands = Layer.merge(ChangeThreadGroup.layer, PlaceThreads.layer).pipe(
    Layer.provide(WorkspaceClient.layer),
    Layer.provide(workspaceHttp(requests)),
    Layer.provide(
      requests.toLayer({
        EditThreadGroup: () => Effect.fail(changed),
        PlaceThreads: () => Effect.fail(changed),
      }),
    ),
  )

  const deletesRooms = [{ group: 'api', room, sequence: 1 }] satisfies [
    { group: string; room: RoomId; sequence: number },
  ]

  const grouped = ChangeThreadGroup.make({
    request: {
      ...drop,
      action: 'add',
      threads: [api.id],
      deletesRooms,
    },
  })

  const placed = PlaceThreads.make({ ...placement, deletesRooms })

  const refusals = await Effect.all([Effect.flip(grouped.effect), Effect.flip(placed.effect)]).pipe(
    Effect.provide(commands),
    Effect.scoped,
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(refusals.map(({ reason }) => reason)).toEqual(['Changed', 'Changed'])
})
