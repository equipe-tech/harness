import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'
import { Story } from 'effect/ui/testing'

import { blankEditor, issued, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { ChangeCoordination } from './settings/components/CoordinationSection.ts'
import { sidebarDrag } from './workspace/components/SidebarDrag.ts'
import { GetThreadLocation, PinThread } from './workspace/thread-organization.ts'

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
const workspace = { preview: false, threads: [grouped, old, docs] }

const groupStory = () =>
  Story.start(AppNoDeps, { selected: api.id })
    .loaded('workspace', workspace)
    .loaded('thread', threadDetail(grouped))

test('creates a group from the selected threads with the last name and icon, not the open thread', () => {
  const name = HtmlLocator.label('Group name')

  threadScene({ preview: false, threads: [api, docs] })(threadDetail(api))
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: 'Select Docs' }))
    .click(HtmlLocator.role('button', { name: 'New group…' }))
    .click(HtmlLocator.role('button', { name: 'Group icon: bolt' }))
    .type(name, 'Release ')
    .keydown(name, 'Enter')
    .expectExact(
      issued(
        ChangeCoordination.make({
          request: {
            project,
            action: 'create',
            name: 'Release',
            icon: 'bolt',
            threads: [docs.id],
            expectedMemberships: [{ thread: docs.id, group: null }],
          },
        }),
      ),
    )
})

const item = (name: string) => HtmlLocator.role('menuitem', { name })

test('disables grouping controls while the workspace reconnects and restores them afterwards', () => {
  const pick = HtmlLocator.role('button', { name: 'Select Docs' })

  const opened = MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: null })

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
    .loaded('workspace', workspace)
    .expect(item('New chat in group'))
    .toHaveAttribute('aria-disabled', false)
    .expect(pick)
    .toBeDisabled(false)
    .childEmit(Menu, 'thread-menu-server', opened)
    .resolve(GetThreadLocation, { path: '/service', branch: 'main' })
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
        ChangeCoordination.make({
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
        ChangeCoordination.make({
          request: {
            project,
            group: group.id,
            action: 'ungroup',
            name: 'Release',
            threads: [api.id, old.id],
          },
        }),
      ),
    )

  groupStory()
    .send(AppMessage.PickedGroupAction({ project, group: group.id, action: 'Pin' }))
    .expectExact(issued(PinThread.make({ id: api.id, pinned: true })))
})

test('a range in New chat skips the previously open member of a collapsed group', () => {
  const end = { ...docs, id: ThreadId.make('end'), group: { id: 'z', name: 'Zebra' } }

  const story = groupStory()
    .loaded('workspace', { preview: false, threads: [docs, grouped, end] })
    .send(AppMessage.ToggledProject({ project: '["/service","release"]' }))
    .send(AppMessage.StartedChat({}))
    .send(AppMessage.PickedSelection({ id: docs.id, mode: 'Toggle' }))
    .send(AppMessage.PickedSelection({ id: end.id, mode: 'Range' }))

  expect(story.model.selection?.expectedMemberships).toEqual([
    { thread: docs.id, group: null },
    { thread: end.id, group: 'z' },
  ])
})
