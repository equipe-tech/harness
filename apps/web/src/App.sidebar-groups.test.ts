import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Menu, MenuEvents, RadioGroup, RadioGroupEvents } from 'effect/ui/kit'
import { Locator, Story } from 'effect/ui/testing'

import { ChangeThreadLifecycle } from './app-lifecycle.ts'
import { blankEditor, issued, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { button } from './button-locator.fixture.ts'
import { ChangeThreadGroup } from './workspace/change-thread-group.ts'
import { sidebarDrag } from './workspace/components/SidebarDrag.ts'
import { ArchiveThread } from './workspace/components/ThreadArchive.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import {
  CopyText,
  GetThreadLocation,
  MarkThreadUnread,
  PinThread,
} from './workspace/thread-organization.ts'

const project = '/service'

const api: ThreadSummary = {
  id: ThreadId.make('server'),
  project,
  projectName: 'Service',
  provider: 'Codex',
  title: 'API',
  lastActivityAt: null,
  status: 'Idle',
}

const docs = { ...api, id: ThreadId.make('docs'), title: 'Docs' }
const group = { id: 'release', name: 'Release' }
const grouped = { ...api, group }
const old = { ...docs, id: ThreadId.make('old'), group, archivedAt: 7 }

const completed: ThreadSummary = {
  ...grouped,
  id: ThreadId.make('done'),
  title: 'Released',
  lifecycle: { state: 'Completed', revision: 'done-1', at: 1 },
}

const snoozed: ThreadSummary = {
  ...grouped,
  id: ThreadId.make('later'),
  title: 'Deferred',
  lifecycle: { state: 'Snoozed', revision: 'later-1', at: 2 },
}

const workspace = { preview: false, threads: [grouped, old, docs, completed, snoozed] }

const groupStory = () =>
  Story.start(AppNoDeps, { selected: api.id })
    .loaded('workspace', workspace)
    .loaded('thread', threadDetail(grouped))

test('creates a group from the selected threads with the last name, icon and color, not the open thread', () => {
  const name = HtmlLocator.label('Group name')

  threadScene({ preview: false, threads: [api, docs] })(threadDetail(api))
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: 'Select Docs' }))
    .childEmit(Menu, 'selection-options', MenuEvents.Picked({ value: 'Create' }))
    .childEmit(RadioGroup, 'group-color', RadioGroupEvents.Picked({ value: 'blue' }))
    .type(HtmlLocator.label('Search icons'), 'LAUNCH')
    .expect(HtmlLocator.role('radio', { name: 'Bolt' }))
    .toBeAbsent()
    .childEmit(RadioGroup, 'group-glyph', RadioGroupEvents.Picked({ value: 'rocket' }))
    .type(name, 'Release ')
    .keydown(name, 'Enter')
    .expectExact(
      issued(
        ChangeThreadGroup.make({
          request: {
            project,
            action: 'create',
            name: 'Release',
            look: { glyph: 'rocket', color: 'blue' },
            threads: [docs.id],
            expectedMemberships: [{ thread: docs.id, group: null }],
          },
        }),
      ),
    )
})

const item = (name: string) => HtmlLocator.role('menuitem', { name })

test('changes only the color of a saved icon, clears both, and keeps the draft after a refusal', () => {
  const original = { ...group, icon: 'package' as const }
  const rename = { project, group: group.id, action: 'rename', expectedName: 'Release' } as const

  const edit = () =>
    groupStory()
      .loaded('workspace', { ...workspace, threads: [{ ...api, group: original }] })
      .send(AppMessage.PickedGroupAction({ project, group: group.id, action: 'Edit' }))

  const colored = ChangeThreadGroup.make({
    request: {
      ...rename,
      name: 'Release',
      look: { glyph: 'package', color: 'teal' },
      expectedLook: { glyph: 'package' },
    },
  })

  const refused = edit()
    .send(AppMessage.PickedGroupColor({ color: 'teal' }))
    .send(AppMessage.SubmittedGroup())
    .fail(issued(colored), new WorkspaceError({ reason: 'InvalidSettings' }))

  expect(refused.model.groupError).toBe('InvalidSettings')
  expect(refused.model.groupEditor).toMatchObject({ look: { glyph: 'package', color: 'teal' } })

  edit()
    .send(AppMessage.PickedGroupColor({ color: 'teal' }))
    .send(AppMessage.PickedGroupGlyph({ glyph: null }))
    .send(AppMessage.SubmittedGroup())
    .expectExact(
      issued(
        ChangeThreadGroup.make({
          request: { ...rename, name: 'Release', look: null, expectedLook: { glyph: 'package' } },
        }),
      ),
    )
})

test('disables grouping controls while the workspace reconnects and restores them afterwards', () => {
  const pick = HtmlLocator.role('button', { name: 'Select Docs' })
  const complete = HtmlLocator.role('button', { name: 'Complete Docs' })

  threadScene(workspace)(threadDetail(grouped))
    .expectMount(blankEditor)
    .expectMount(sidebarDrag([grouped, docs], null, AppMessage.DroppedThreads))
    .loaded('workspace', { ...workspace, reconnecting: true })
    .childEmit(Menu, 'group-options-["/service","release"]', opened)
    .expect(item('New chat in group'))
    .toHaveAttribute('aria-disabled', 'true')
    .expect(item('Edit group name and icon…'))
    .toHaveAttribute('aria-disabled', 'true')
    .expect(pick)
    .toBeDisabled()
    .expect(complete)
    .toBeDisabled()
    .expect(complete)
    .toHaveAttribute('data-hint', 'Waiting for the connection')
    .loaded('workspace', workspace)
    .expect(complete)
    .toBeDisabled(false)
    .expect(item('New chat in group'))
    .toHaveAttribute('aria-disabled', false)
    .expect(pick)
    .toBeDisabled(false)
    .childEmit(Menu, 'thread-menu-server', opened)
    .resolve(GetThreadLocation, { path: '/service', branch: 'main' })
    .childEmit(Menu, 'thread-menu-server-Group', opened)
    .expect(item('Remove from group'))
    .toHaveAttribute('aria-disabled', false)
    .loaded('workspace', { ...workspace, reconnecting: true })
    .expect(item('Remove from group'))
    .toHaveAttribute('aria-disabled', 'true')
    .expect(item('Rename thread'))
    .toHaveAttribute('aria-disabled', false)
})

test('rejects changed selection membership before moving and preserves the original snapshot for review', () => {
  const edited = groupStory()
    .send(AppMessage.PickedRowGroup({ id: docs.id, action: 'Move' }))
    .loaded('workspace', {
      ...workspace,
      threads: [grouped, { ...docs, group: { id: 'other', name: 'Other' } }],
    })
    .send(AppMessage.ChoseDestination({ group: group.id }))
    .expectExact()

  expect(edited.model.groupError).toBe('InvalidSettings')
  expect(edited.model.selection?.expectedMemberships).toEqual([{ thread: docs.id, group: null }])
})

test('edits and dissolves the original group including archived members but pins only live members', () => {
  const edit = groupStory()
    .send(AppMessage.PickedGroupAction({ project, group: group.id, action: 'Edit' }))
    .send(AppMessage.EditedGroupTitle({ name: 'Rollout' }))
    .send(AppMessage.SubmittedGroup())
    .expectExact(
      issued(
        ChangeThreadGroup.make({
          request: {
            project,
            group: group.id,
            action: 'rename',
            expectedName: 'Release',
            name: 'Rollout',
          },
        }),
      ),
    )

  expect(edit.model.groupPending).toBe(true)

  groupStory()
    .send(AppMessage.PickedGroupAction({ project, group: group.id, action: 'Ungroup' }))
    .expectExact()
    .send(AppMessage.SubmittedGroup())
    .expectExact(
      issued(
        ChangeThreadGroup.make({
          request: {
            project,
            group: group.id,
            action: 'ungroup',
            name: 'Release',
            threads: [api.id, old.id, completed.id, snoozed.id],
          },
        }),
      ),
    )

  groupStory()
    .send(AppMessage.PickedGroupAction({ project, group: group.id, action: 'Pin' }))
    .expectExact(issued(PinThread.make({ id: api.id, pinned: true })))
})

const groupMenu = 'group-options-["/service","release"]'
const opened = MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: null })

const groupScene = (...extra: ReadonlyArray<ThreadSummary>) =>
  threadScene({ ...workspace, threads: [...workspace.threads, ...extra] })(threadDetail(grouped))
    .expectMount(blankEditor)
    .expectMount(sidebarDrag([grouped, docs, ...extra], null, AppMessage.DroppedThreads))

test('aligns the group menu to its options button when that button has its own id', () => {
  groupScene()
    .childEmit(
      Menu,
      groupMenu,
      MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: 'hinted-control-1' }),
    )
    .expect(HtmlLocator.role('menu'))
    .toHaveAttribute('data-align', 'end')
})

test('keeps a starting chat in its group without blocking a new chat or an ungroup', () => {
  const starting = { ...grouped, id: ThreadId.make('starting'), starting: true as const }

  const story = () =>
    groupStory().loaded('workspace', { ...workspace, threads: [api, completed, starting] })

  expect(
    story().send(AppMessage.PickedGroupAction({ project, group: group.id, action: 'New' })).model,
  ).toMatchObject({ groupError: null, chatProject: project, chatGroup: group.id })

  expect(
    story().send(AppMessage.PickedGroupAction({ project, group: group.id, action: 'Ungroup' }))
      .model.groupEditor,
  ).toMatchObject({ mode: 'Ungroup', threads: [completed.id, starting.id] })
})

test('offers no new chat in a group whose only visible member never finished starting', () => {
  const failed = {
    ...grouped,
    id: ThreadId.make('failed'),
    title: 'Placed',
    status: 'Failed' as const,
    starting: true as const,
  }

  const threads = [docs, old, failed]

  const refused = groupStory()
    .loaded('workspace', { ...workspace, threads: [api, ...threads] })
    .send(AppMessage.PickedGroupAction({ project, group: group.id, action: 'New' }))
    .expectExact()

  expect(refused.model.groupError).toBe('InvalidSettings')

  threadScene({ ...workspace, threads })(threadDetail(docs))
    .expectMount(blankEditor)
    .childEmit(Menu, groupMenu, opened)
    .expect(item('Edit group name and icon…'))
    .toExist()
    .expect(item('New chat in group'))
    .toBeAbsent()
})

test('offers a new chat on the group heading once a snoozed member can hold it', () => {
  const failed = {
    ...grouped,
    id: ThreadId.make('failed'),
    status: 'Failed' as const,
    starting: true as const,
  }

  const newChat = HtmlLocator.role('button', { name: 'New chat in Release' })

  threadScene({ ...workspace, threads: [docs, failed] })(threadDetail(docs))
    .expectMount(blankEditor)
    .expect(button('Group options for Release'))
    .toExist()
    .expect(newChat)
    .toBeAbsent()
    .loaded('workspace', { ...workspace, threads: [docs, failed, snoozed] })
    .expect(newChat)
    .toBeDisabled(false)
})

test('replaces the list heading with only the actions that apply to the selected threads', () => {
  const heading = HtmlLocator.role('heading', { name: 'Projects' })
  const running: ThreadSummary = { ...api, id: ThreadId.make('build'), title: 'Build', pinnedAt: 3 }

  const scene = groupScene({ ...running, status: 'Running' })
    .click(button('Select Build'))
    .expect(heading)
    .toBeAbsent()
    .expect(button('Complete'))
    .toBeDisabled()
    .click(button('Select API'))
    .expect(button('Complete'))
    .toBeDisabled(false)
    .childEmit(Menu, 'selection-options', opened)

  expect(scene.all(HtmlLocator.role('menuitem')).map(Locator.textOf)).toEqual([
    'Complete',
    'Snooze…',
    'Never auto-complete',
    'Pin (1)',
    'Unpin (1)',
    'Mark unread (1)',
    'Move to group…',
    'New group…',
    'Remove from group',
    'Archive (1)…',
  ])

  scene
    .childEmit(Menu, 'selection-options', MenuEvents.RequestedClose({ reason: 'escape-key' }))
    .click(button('Archive'))
    .expect(button('Confirm archive (1)'))
    .toExist()
    .click(button('Cancel'))
    .click(button('Clear selection'))
    .expect(heading)
    .toExist()
})

test('marks only the eligible selected thread unread from the selection menu', () => {
  groupScene({ ...api, id: ThreadId.make('build'), title: 'Build', status: 'Running' })
    .click(button('Select Build'))
    .click(button('Select API'))
    .childEmit(Menu, 'selection-options', MenuEvents.Picked({ value: 'MarkUnread' }))
    .expectExact(issued(MarkThreadUnread.make({ id: api.id })))
})

test('targets only the row for complete and open next, not an unrelated selection', () => {
  groupScene()
    .click(button('Select API'))
    .childEmit(Menu, 'thread-menu-docs', MenuEvents.Picked({ value: 'CompleteNext' }))
    .expectExact(
      issued(
        ChangeThreadLifecycle.make({
          id: docs.id,
          sequence: 0,
          revision: null,
          change: { _tag: 'Complete' },
        }),
      ),
    )
})

test('uses the checked membership for bulk completion and replaces it for a group snooze', () => {
  const build: ThreadSummary = {
    ...grouped,
    id: ThreadId.make('build'),
    title: 'Build',
    status: 'Running',
  }

  groupScene(build)
    .click(button('Select Docs'))
    .click(button('Select API'))
    .click(button('Complete'))
    .expectExact()
    .expect(button('Complete (2)'))
    .toExist()
    .click(button('Cancel'))
    .childEmit(Menu, groupMenu, opened)
    .childEmit(Menu, groupMenu, MenuEvents.Picked({ value: 'Snooze' }))
    .expectExact()
    .click(button('Indefinitely'))
    .click(button('Snooze (2)'))
    .expectExact(
      issued(
        ChangeThreadLifecycle.make({
          id: api.id,
          sequence: 0,
          revision: null,
          change: { _tag: 'Snooze', until: null, wakeOnResult: true },
        }),
      ),
      issued(
        ChangeThreadLifecycle.make({
          id: build.id,
          sequence: 0,
          revision: null,
          change: { _tag: 'Snooze', until: null, wakeOnResult: true },
        }),
      ),
    )
})

test('copies the reference of a group and reports a refused clipboard', () => {
  const scene = groupScene()
    .childEmit(Menu, groupMenu, opened)
    .childEmit(Menu, groupMenu, MenuEvents.Picked({ value: 'CopyReference' }))
    .fail(issued(CopyText.make({ text: '[[group:release]]' })), 'Denied')

  scene
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Could not copy to the clipboard.')
    .click(button('Dismiss'))
    .expect(HtmlLocator.role('alert'))
    .toBeAbsent()
})

test('does not add new members or follow a captured group member into a hidden state', () => {
  const pick = AppMessage.PickedGroupAction({
    project,
    group: group.id,
    action: 'Complete',
    ids: [api.id],
  })

  groupStory()
    .loaded('workspace', { ...workspace, threads: [grouped, { ...docs, group }] })
    .send(pick)
    .expectExact(
      issued(
        ChangeThreadLifecycle.make({
          id: api.id,
          sequence: 0,
          revision: null,
          change: { _tag: 'Complete' },
        }),
      ),
    )

  const stale = groupStory()
    .loaded('workspace', {
      ...workspace,
      threads: [
        { ...snoozed, id: api.id },
        { ...docs, group },
      ],
    })
    .send(pick)
    .expectExact()

  expect(stale.model.groupError).toBe('InvalidSettings')
})

test('refuses a group move when the selected member was snoozed after opening the picker', () => {
  const stale = groupStory()
    .send(AppMessage.PickedGroupAction({ project, group: group.id, action: 'Move' }))
    .loaded('workspace', {
      ...workspace,
      threads: [
        { ...snoozed, id: api.id },
        { ...docs, group: { id: 'other', name: 'Other' } },
      ],
    })
    .send(AppMessage.ChoseDestination({ group: 'other' }))
    .expectExact()

  expect(stale.model.groupError).toBe('InvalidSettings')
})

test('archives only completed group members after review and rejects a reopened target', () => {
  groupScene()
    .childEmit(Menu, groupMenu, opened)
    .childEmit(Menu, groupMenu, MenuEvents.Picked({ value: 'ArchiveCompleted' }))
    .expectExact()
    .click(button('Confirm archive (1)'))
    .expectExact(issued(ArchiveThread.make({ id: completed.id, completedRevision: 'done-1' })))

  const stale = groupStory()
    .send(AppMessage.PickedGroupAction({ project, group: group.id, action: 'ArchiveCompleted' }))
    .expectExact()
    .loaded('workspace', {
      ...workspace,
      threads: [grouped, { ...completed, lifecycle: { state: 'Active', revision: 'open', at: 3 } }],
    })
    .send(AppMessage.ConfirmedBulkArchive({ request: 1 }))
    .expectExact()

  expect(stale.model.bulkThreads?.phase).toBe('Changed')

  stale.send(AppMessage.DismissedBulkThreads({ request: 2 })).expectExact()

  expect(stale.model.selection).toBeNull()
})

test('reviews a completed-only group from a completed row without including another project or group', () => {
  const second: ThreadSummary = {
    ...completed,
    id: ThreadId.make('second'),
    title: 'Second',
    lifecycle: { state: 'Completed', revision: 'second-1', at: 2, reason: 'Manual' },
  }

  const foreign = { ...completed, id: ThreadId.make('foreign'), project: '/other' }
  const other = { ...completed, id: ThreadId.make('other'), group: { id: 'other', name: 'Other' } }
  const threads = [docs, completed, second, foreign, other, old]

  threadScene({ preview: false, threads })(threadDetail(docs))
    .expectMount(blankEditor)
    .expect(button('Group options for Release'))
    .toBeAbsent()
    .click(HtmlLocator.role('button', { name: /^Completed/u }))
    .childEmit(Menu, 'thread-menu-done', opened)
    .resolve(GetThreadLocation, { path: project, branch: 'main' })
    .childEmit(Menu, 'thread-menu-done-Group', opened)
    .expect(HtmlLocator.role('menuitem', { name: 'Archive completed in group…' }))
    .toExist()
    .childEmit(Menu, 'thread-menu-done-Group', MenuEvents.Picked({ value: 'ArchiveCompleted' }))
    .expectExact()
    .click(button('Confirm archive (2)'))
    .expectExact(
      issued(ArchiveThread.make({ id: completed.id, completedRevision: 'done-1' })),
      issued(ArchiveThread.make({ id: second.id, completedRevision: 'second-1' })),
    )
})

test('a new group archive supersedes a snooze review and ignores its late confirmation', () => {
  const story = groupStory()
    .send(AppMessage.RequestedLifecycle({ action: 'Snooze', ids: [docs.id] }))
    .send(AppMessage.PickedGroupAction({ project, group: group.id, action: 'ArchiveCompleted' }))
    .send(AppMessage.ConfirmedLifecycle({ request: 1 }))
    .expectExact()

  expect(story.model.lifecycleBatch).toBeNull()
  expect(story.model.bulkThreads?.phase).toBe('Review')

  expect(story.model.selection?.expectedMemberships).toEqual([
    { thread: completed.id, group: 'release' },
  ])
})

test('a new selection replaces settled lifecycle results but leaves pending writes alone', () => {
  const pick = AppMessage.PickedSelection({ id: docs.id, mode: 'Toggle' })

  const story = groupStory()
    .send(AppMessage.RequestedLifecycle({ action: 'Complete', ids: [api.id] }))
    .keepPending(ChangeThreadLifecycle)
    .send(pick)

  expect(story.model.lifecycleBatch?.phase).toBe('Pending')
  expect(story.model.selection).toBeNull()

  story.resolve(ChangeThreadLifecycle, { state: 'Completed', at: 12, revision: 'c' })

  expect(story.model.lifecycleBatch?.phase).toBe('Results')

  story.send(pick).expectExact()

  expect(story.model.lifecycleBatch).toBeNull()
  expect(story.model.selection?.expectedMemberships).toEqual([{ thread: docs.id, group: null }])
})

test.each([
  ['in New chat skips the previously open', AppMessage.StartedChat({})],
  ['under the Inbox overview skips the covered', AppMessage.OpenedInbox()],
])('a range %s member of a collapsed group', (_, covering) => {
  const end = { ...docs, id: ThreadId.make('end'), group: { id: 'z', name: 'Zebra' } }

  const story = groupStory()
    .loaded('workspace', { preview: false, threads: [docs, grouped, end] })
    .send(AppMessage.ToggledProject({ project: '["/service","release"]' }))
    .send(covering)
    .send(AppMessage.PickedSelection({ id: docs.id, mode: 'Toggle' }))
    .send(AppMessage.PickedSelection({ id: end.id, mode: 'Range' }))

  expect(story.model.selection?.expectedMemberships).toEqual([
    { thread: docs.id, group: null },
    { thread: end.id, group: 'z' },
  ])
})

test('a selected row that leaves a closed shelf with its conversation is no longer a bulk target', () => {
  const ids = [completed.id, docs.id]

  const selected = () =>
    Story.start(AppNoDeps, { selected: completed.id })
      .loaded('workspace', workspace)
      .loaded('thread', threadDetail(completed))
      .send(AppMessage.PickedThread({ id: completed.id }))
      .resolve(RememberThread, undefined)
      .send(AppMessage.PickedSelection({ id: completed.id, mode: 'Toggle' }))
      .send(AppMessage.PickedSelection({ id: docs.id, mode: 'Toggle' }))

  const request = AppMessage.RequestedLifecycle({ action: 'Complete', ids })

  expect(selected().send(request).model.lifecycleBatch?.phase).toBe('Review')

  expect(selected().send(AppMessage.StartedChat({})).send(request).model.lifecycleBatch).toBeNull()
})
