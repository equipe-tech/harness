import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import { issued } from '../../app-scene.test-utils.ts'
import { button } from '../../projects/components/project-dialog-play.test-utils.ts'
import { GetCoordination } from '../../queries/GetCoordination.ts'
import { ChangeCoordination, CoordinationSectionNoDeps } from './CoordinationSection.ts'

const project = '/work/ledger'

const api: ThreadSummary = {
  project,
  id: ThreadId.make('api'),
  projectName: 'Ledger',
  title: 'Service',
  status: 'Idle',
  provider: 'Codex',
  lastActivityAt: null,
}

const client = { ...api, id: ThreadId.make('client'), title: 'Client' }
const props = { project, live: true, threads: [api, client] }

const settings = {
  project,
  enabled: false,
  results: false,
  manage: false,
  recipients: [],
  starts: [],
  groups: [],
}

const requests = HtmlLocator.role('switch', { name: 'Allow thread requests' })
const recipient = HtmlLocator.role('switch', { name: 'Client' })
const name = HtmlLocator.label('Group name')

test('opt-in grants no extra access, retains a prior archived grant and excludes ineligible choices', () => {
  const archived = { ...api, archivedAt: 1 }

  const threads = [
    archived,
    { ...api, id: ThreadId.make('not-granted'), title: 'Old', archivedAt: 2 },
    { ...api, id: ThreadId.make('worker'), title: 'Worker', coordinator: api.id },
    { ...api, id: ThreadId.make('outside'), title: 'Other', project: '/work/other' },
    { ...api, id: ThreadId.make('start'), title: 'Starting', starting: true as const },
    client,
  ]

  HtmlScene.start(CoordinationSectionNoDeps, { ...props, threads })
    .loaded('settings', { ...settings, recipients: [api.id] })
    .expect(HtmlLocator.role('switch', { name: 'Old' }))
    .toBeAbsent()
    .expect(HtmlLocator.role('switch', { name: 'Worker' }))
    .toBeAbsent()
    .expect(HtmlLocator.role('switch', { name: 'Other' }))
    .toBeAbsent()
    .expect(HtmlLocator.role('switch', { name: 'Starting' }))
    .toBeAbsent()
    .expect(HtmlLocator.role('switch', { name: 'Service' }))
    .toHaveAttribute('aria-checked', 'true')
    .click(requests)
    .expectExact(
      issued(
        ChangeCoordination.make({
          request: { project, change: { _tag: 'Grant', field: 'enabled', checked: true } },
        }),
      ),
    )
})

test('can revoke a saved recipient without first re-enabling requests', () => {
  HtmlScene.start(CoordinationSectionNoDeps, props)
    .loaded('settings', { ...settings, results: true, recipients: [client.id] })
    .expect(HtmlLocator.role('switch', { name: 'Share final answers' }))
    .toBeDisabled(false)
    .expect(HtmlLocator.role('switch', { name: 'Service' }))
    .toBeDisabled()
    .click(recipient)
    .expectExact(
      issued(
        ChangeCoordination.make({
          request: { project, change: { _tag: 'Recipient', thread: client.id, checked: false } },
        }),
      ),
    )
})

test('blocks foreign and refreshing policy and sends only the chosen recipient', () => {
  const policy = {
    ...settings,
    enabled: true,
    results: true,
    recipients: [api.id, ThreadId.make('gone')],
  }

  HtmlScene.start(CoordinationSectionNoDeps, props)
    .loaded('settings', { ...policy, project: '/work/other' })
    .expect(requests)
    .toBeAbsent()
    .loaded('settings', policy, { waiting: true })
    .expect(recipient)
    .toBeDisabled()
    .loaded('settings', policy)
    .click(recipient)
    .expectExact(
      issued(
        ChangeCoordination.make({
          request: { project, change: { _tag: 'Recipient', thread: client.id, checked: true } },
        }),
      ),
    )
    .expect(requests)
    .toBeDisabled()
    .resolve(ChangeCoordination, { ...policy, project: '/work/other' })
    .expect(HtmlLocator.role('alert'))
    .toExist()
    .props({ ...props, live: false })
    .expect(requests)
    .toBeDisabled()
})

test('creates a group from the final edit without enabling requests and addresses the returned ID on removal', () => {
  const grouped = {
    ...settings,
    groups: [{ id: 'server-group', name: 'Shipping', threads: [api.id, client.id] }],
  }

  HtmlScene.start(CoordinationSectionNoDeps, props)
    .loaded('settings', settings)
    .expect(recipient)
    .toBeDisabled()
    .given((model) => ({ ...model, panel: 'Groups' }))
    .click(button('Select Service'))
    .click(button('Select Client'))
    .type(name, 'Shipping ')
    .keydown(name, 'Enter')
    .expectExact(
      issued(
        ChangeCoordination.make({
          request: {
            project,
            action: 'create',
            name: 'Shipping',
            icon: null,
            threads: [api.id, client.id],
            expectedMemberships: [
              { thread: api.id, group: null },
              { thread: client.id, group: null },
            ],
          },
        }),
      ),
    )
    .resolve(ChangeCoordination, grouped)
    .loaded('settings', grouped)
    .click(button('Remove Service'))
    .expectExact(
      issued(
        ChangeCoordination.make({
          request: { project, action: 'remove', group: 'server-group', threads: [api.id] },
        }),
      ),
    )
})

test('sends the displayed membership and requires review after a conflicting add', () => {
  const group = { id: 'shipping', name: 'Shipping', threads: [api.id] }
  const other = { id: 'billing', name: 'Billing', threads: [client.id] }
  const request = { project, action: 'add', group: group.id, threads: [client.id] } as const

  const scene = HtmlScene.start(CoordinationSectionNoDeps, props)
    .loaded('settings', { ...settings, groups: [group] })
    .given((model) => ({ ...model, panel: 'Groups', group: group.id }))
    .click(button('Add Client'))
    .expectExact(issued(ChangeCoordination.make({ request: { ...request, expectedGroup: null } })))

  expect(scene.pending[0]?.command.invalidates).toEqual([GetCoordination.entry({ project })])

  scene
    .fail(ChangeCoordination, new WorkspaceError({ reason: 'InvalidSettings' }))
    .loaded('settings', { ...settings, groups: [group, other] })
    .expectNone()
    .expect(HtmlLocator.role('alert'))
    .toExist()
    .click(button('Move here Client'))
    .expectExact(
      issued(ChangeCoordination.make({ request: { ...request, expectedGroup: 'billing' } })),
    )
})

test('refreshes instead of reinterpreting a delayed add after a membership update', () => {
  const story = Story.start(CoordinationSectionNoDeps, props)
    .loaded('settings', {
      ...settings,
      groups: [
        { id: 'shipping', name: 'Shipping', threads: [api.id] },
        { id: 'billing', name: 'Billing', threads: [client.id] },
      ],
    })
    .given((model) => ({ ...model, panel: 'Groups', group: 'shipping' }))
    .send({
      _tag: 'RequestedChange',
      edit: { _tag: 'ChangedMember', thread: client.id, group: 'shipping', expectedGroup: null },
    })

  expect(story.model).toMatchObject({ error: 'InvalidSettings', saving: false })

  expect(story.pending.map(({ command }) => [command.name, command.args])).toEqual([
    ['settings/RefreshCoordination', { project }],
  ])
})

test('cannot create a partial group when a selected thread disappears before Enter', () => {
  HtmlScene.start(CoordinationSectionNoDeps, props)
    .loaded('settings', settings)
    .given((model) => ({ ...model, panel: 'Groups' }))
    .click(button('Select Service'))
    .click(button('Select Client'))
    .type(name, 'Release')
    .props({ ...props, threads: [api] })
    .expect(button('Create group'))
    .toBeDisabled()
    .keydown(name, 'Enter')
    .expectNone()
})

test('a rename keeps the name seen when typing began and asks for a review before replacing a newer one', () => {
  const group = { id: 'shipping', name: 'Shipping', threads: [api.id] }
  const newer = { ...settings, groups: [{ ...group, name: 'Billing' }] }
  const rename = { project, action: 'rename', group: group.id, name: 'Release' } as const

  HtmlScene.start(CoordinationSectionNoDeps, props)
    .loaded('settings', { ...settings, groups: [group] })
    .given((model) => ({ ...model, panel: 'Groups', group: group.id }))
    .type(name, 'Rel')
    .loaded('settings', newer)
    .type(name, 'Release')
    .click(button('Rename group'))
    .expectExact(
      issued(ChangeCoordination.make({ request: { ...rename, expectedName: 'Shipping' } })),
    )
    .fail(ChangeCoordination, new WorkspaceError({ reason: 'InvalidSettings' }))
    .loaded('settings', newer)
    .expect(HtmlLocator.role('alert'))
    .toHaveText(
      'Settings may have changed. Review permissions, group names and members before trying again.',
    )
    .expect(name)
    .toHaveValue('Release')
    .click(button('Rename group'))
    .expectExact(
      issued(ChangeCoordination.make({ request: { ...rename, expectedName: 'Billing' } })),
    )
})

test('a new group sends the memberships seen at selection and keeps its text after a conflict', () => {
  const billing = { id: 'billing', name: 'Billing', threads: [api.id] }

  const create = {
    project,
    action: 'create',
    name: 'Release',
    icon: null,
    threads: [api.id],
  } as const

  HtmlScene.start(CoordinationSectionNoDeps, props)
    .loaded('settings', settings)
    .given((model) => ({ ...model, panel: 'Groups' }))
    .click(button('Select Service'))
    .loaded('settings', { ...settings, groups: [billing] })
    .type(name, 'Release')
    .click(button('Create group'))
    .expectExact(
      issued(
        ChangeCoordination.make({
          request: { ...create, expectedMemberships: [{ thread: api.id, group: null }] },
        }),
      ),
    )
    .fail(ChangeCoordination, new WorkspaceError({ reason: 'InvalidSettings' }))
    .loaded('settings', { ...settings, groups: [billing] })
    .expect(HtmlLocator.role('alert'))
    .toExist()
    .expect(name)
    .toHaveValue('Release')
    .click(button('Create group'))
    .expectExact(
      issued(
        ChangeCoordination.make({
          request: { ...create, expectedMemberships: [{ thread: api.id, group: 'billing' }] },
        }),
      ),
    )
})

test('requires fresh confirmation when a group gains another member before ungrouping', () => {
  const group = { id: 'shipping', name: 'Shipping', threads: [api.id] }

  HtmlScene.start(CoordinationSectionNoDeps, props)
    .loaded('settings', { ...settings, groups: [group] })
    .given((model) => ({ ...model, panel: 'Groups', group: group.id }))
    .click(button('Ungroup'))
    .expectNone()
    .loaded('settings', { ...settings, groups: [{ ...group, threads: [api.id, client.id] }] })
    .expect(button('Confirm ungroup'))
    .toBeDisabled()
    .click(button('Cancel'))
    .click(button('Ungroup'))
    .click(button('Confirm ungroup'))
    .expectExact(
      issued(
        ChangeCoordination.make({
          request: {
            project,
            group: 'shipping',
            action: 'ungroup',
            name: 'Shipping',
            threads: [api.id, client.id],
          },
        }),
      ),
    )
    .fail(ChangeCoordination, new WorkspaceError({ reason: 'InvalidSettings' }))
    .expect(HtmlLocator.role('alert'))
    .toExist()
    .expect(button('Confirm ungroup'))
    .toBeAbsent()
})

test('revokes contact from the starter without turning on the project recipient switch', () => {
  const revoke = button('Revoke start contact from Service to Client')
  const policy = { ...settings, enabled: true, starts: [{ source: api.id, target: client.id }] }

  HtmlScene.start(CoordinationSectionNoDeps, props)
    .loaded('settings', policy)
    .expect(recipient)
    .toHaveAttribute('aria-checked', 'false')
    .click(revoke)
    .expectExact(
      issued(
        ChangeCoordination.make({
          request: { project, change: { _tag: 'RevokeStart', source: api.id, target: client.id } },
        }),
      ),
    )
    .expect(revoke)
    .toBeDisabled()
    .resolve(ChangeCoordination, { ...policy, starts: [] })
    .loaded('settings', { ...policy, starts: [] })
    .expect(revoke)
    .toBeAbsent()
    .expect(recipient)
    .toHaveAttribute('aria-checked', 'false')
})
