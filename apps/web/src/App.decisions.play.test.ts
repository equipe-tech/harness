import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type {
  DecisionProposal,
  DecisionScope,
  DecisionUpdate,
  ProjectDecision,
  ProjectDecisions,
} from '@harness/contracts/project-decisions'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Layer, Queue, Stream } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { run, settled } from './app-play.test-utils.ts'
import { edited, threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { App } from './App.ts'
import { button } from './button-locator.fixture.ts'
import {
  live,
  workspaceHttp,
  workspaceProtocol,
  workspaceRequests,
} from './workspace-rpc.test-utils.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { workspaceWatches } from './workspace/services/WorkspaceClient.ts'

const thread = ThreadId.make('units')
const project = '/work/shop'
const source = { thread, sequence: 4, revision: 0 }

const detail: ThreadDetail = {
  ...threadDetail({
    id: thread,
    title: 'Choose units',
    project,
    projectName: 'Shop',
    provider: 'Codex',
    status: 'Done',
    lastActivityAt: null,
  }),
  sequence: 6,
  timeline: [
    { _tag: 'Message', role: 'User', text: 'Use metric.', sentAt: null, sequence: 4 },
    { _tag: 'Message', role: 'Assistant', text: 'Done.', sentAt: null, sequence: 6, final: true },
  ],
}

const other = { ...detail, id: ThreadId.make('other'), title: 'Other thread' }

const proposal: DecisionProposal = {
  id: 'proposal',
  operation: 'Add',
  target: null,
  choice: 'Use metres',
  why: 'Consistent scaling',
  instead: 'feet',
  source,
  quote: 'Use metric.',
}

const standing: ProjectDecision = {
  number: 2,
  at: 12_000,
  choice: 'Use metres',
  why: 'Consistent scaling',
  instead: 'feet',
  replaces: 1,
  retired: false,
  source,
}

const previous: ProjectDecision = {
  number: 1,
  at: 10_000,
  choice: 'Use feet',
  why: null,
  instead: null,
  replaces: null,
  retired: true,
  source: { ...source, thread: other.id },
}

const scoped = { ...standing, appliesWhen: 'Cutting stock' }

const snapshot: ProjectDecisions = {
  project,
  thread,
  version: 'v1',
  permitted: true,
  observer: { enabled: true, model: 'observer', thinking: 'low' },
  decisions: [],
  proposal,
}

const approved = { ...snapshot, version: 'v2', proposal: null, decisions: [standing, previous] }

const requests = workspaceRequests(
  'MarkThreadRead',
  'GetProviderUsage',
  'GetNewChat',
  'UpdateProjectDecisions',
)

const listed = { preview: false, threads: [detail, other] }

const mountWith = Effect.fnUntraced(function* (workspace = live(listed), olderServer = false) {
  const frames = yield* Queue.unbounded<ProjectDecisions>()
  const replies = yield* Queue.unbounded<ProjectDecisions | WorkspaceError | 'Broken'>()
  const watches: Array<DecisionScope> = []
  const updates: Array<DecisionUpdate> = []

  const http = olderServer
    ? workspaceHttp(requests.omit('UpdateProjectDecisions'))
    : workspaceHttp(requests)

  const client = http.pipe(
    Layer.provide(
      requests.toLayer({
        MarkThreadRead: () => Effect.void,
        GetProviderUsage: () => Effect.succeed({ accounts: [] }),
        GetNewChat: () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' })),
        UpdateProjectDecisions: (request) =>
          Effect.gen(function* () {
            updates.push(request)

            const result = yield* Queue.take(replies)

            if (result === 'Broken') {
              return yield* Effect.die('Broken response')
            }

            return result instanceof WorkspaceError ? yield* Effect.fail(result) : result
          }),
      }),
    ),
  )

  const protocol = workspaceProtocol(
    workspace,
    (id) => live(id === thread ? detail : other),
    undefined,
    undefined,
    (scope) => {
      watches.push(scope)

      return Stream.fromQueue(frames)
    },
  )

  const app = App.pipe(
    Component.provide(
      Layer.mergeAll(
        client,
        workspaceWatches(protocol, { token: () => undefined, lock: () => undefined }),
        RememberThread.toLayer(() => Effect.void),
        KeyValueStore.layerMemory,
      ),
    ),
  )

  const play = yield* HtmlPlay.make(app, { selected: thread })

  const openBoard = Effect.suspend(() => {
    play.root.send(AppMessage.OpenedBoard())

    return play.expect(direction).toExist()
  })

  return {
    play,
    openBoard,
    watches,
    updates,
    push: (view: ProjectDecisions) => settled(frames, view),
    reply: (response: ProjectDecisions | WorkspaceError | 'Broken') => settled(replies, response),
  }
})

const mount = mountWith()

const timeline = HtmlLocator.role('region', { name: 'Conversation timeline' })
const direction = HtmlLocator.role('region', { name: 'Project decisions' })
const card = HtmlLocator.role('region', { name: 'Suggested decision' })
const choice = HtmlLocator.label('Decision')
const condition = HtmlLocator.label('Applies when')
const approve = button('Approve')

test('edits only the proposed text, reflects the save response and holds one watch for the thread', () =>
  run(
    Effect.gen(function* () {
      const { play, openBoard, watches, updates, push, reply } = yield* mount

      yield* play.expect(card).toBeAbsent()

      yield* push({ ...snapshot, observer: { ...snapshot.observer, enabled: false } })

      yield* play.expect(approve).toBeAbsent()

      yield* push({ ...snapshot, permitted: false })

      yield* play.expect(card).toBeAbsent()

      yield* push({ ...snapshot, proposal: { ...proposal, appliesWhen: 'Cutting stock' } })

      yield* play
        .expect(card)
        .toHaveText(
          /Use metric\..*Use metres.*Applies when: Cutting stock.*instead of feet.*Consistent scaling/su,
        )

      yield* play.expect(timeline).toHaveText(/^Use metric\.Done\.$/u)

      yield* play.click(button('Edit'))

      yield* play.type(choice, '  Use centimetres ')

      yield* play.type(HtmlLocator.label('Instead of'), '')

      yield* play.click(approve)

      yield* play.expect(approve).toBeDisabled()

      expect(updates).toEqual([
        {
          project,
          thread,
          version: 'v1',
          change: {
            _tag: 'Accept',
            id: 'proposal',
            text: {
              choice: 'Use centimetres',
              instead: null,
              why: 'Consistent scaling',
              appliesWhen: 'Cutting stock',
            },
          },
        },
      ])

      yield* reply({ ...approved, decisions: [{ ...scoped, choice: 'Use centimetres' }] })

      yield* play.expect(approve).toBeAbsent()

      yield* play.expect(timeline).toHaveText(/Use centimetres.*Applies when: Cutting stock/su)

      yield* openBoard

      expect(watches).toEqual([{ thread, project: '/work/shop' }])
    }),
  ))

test('keeps retired decisions folded and appends a reference without replacing or sending a draft', () =>
  run(
    Effect.gen(function* () {
      const { play, openBoard, push } = yield* mount
      const draft = HtmlLocator.role('textbox', { name: 'Message draft' })

      yield* push({ ...approved, decisions: [scoped, previous] })

      yield* play.fire(draft, 'field-change', { detail: edited('Check precision.') })

      yield* openBoard

      yield* play.expect(Locator.text('Use feet')).toBeAbsent()

      yield* play.click(button('1 retired'))

      yield* play.expect(Locator.text('Changed · Now D2')).toExist()

      yield* play.expect(timeline).toHaveText(/^Use metric\.(?!.*Use feet).*Done\.$/su)

      const projectRow = Locator.inside(direction, button('Reference D2 in your message'))

      yield* play.click(projectRow)

      expect(play.root.model()?.drafts[thread]?.message.text).toBe(
        'Check precision.\n\nAbout D2: “Use metres”\nApplies when: Cutting stock\n',
      )
    }),
  ))

test('refuses stale edits, refreshes on busy, and never rolls back a newer stream frame', () =>
  run(
    Effect.gen(function* () {
      const { play, push, reply, watches, updates } = yield* mount

      yield* push(snapshot)

      yield* play.click(button('Edit'))

      yield* play.type(condition, 'Cutting stock')

      yield* play.click(approve)

      yield* reply(new WorkspaceError({ reason: 'Busy' }))

      expect(watches).toEqual([
        { project, thread },
        { project, thread },
      ])

      yield* push({ ...snapshot, version: 'v2' })

      yield* play.expect(condition).toHaveValue('Cutting stock')

      yield* play.expect(approve).toBeDisabled()

      yield* play.keydown(condition, 'Enter', { ctrl: true })

      expect(updates).toHaveLength(1)

      yield* play.click(button('Cancel'))

      yield* play.click(button('Dismiss'))

      expect(updates.at(-1)).toEqual({
        project,
        thread,
        version: 'v2',
        change: { _tag: 'Dismiss', id: 'proposal' },
      })

      yield* push({ ...approved, version: 'v4' })

      yield* reply({ ...snapshot, version: 'v3', proposal: null })

      yield* play.expect(timeline).toHaveText(/Use metres/u)
    }),
  ))

test('drops the old project view on navigation and ignores a late commit from the previous thread', () =>
  run(
    Effect.gen(function* () {
      const { play, openBoard, watches, push, reply } = yield* mount

      yield* push(snapshot)

      yield* play.click(approve)

      yield* play.click(button('Other thread'))

      yield* play.expect(card).toBeAbsent()

      expect(watches).toEqual([
        { project, thread },
        { project, thread: other.id },
      ])

      yield* push({ ...approved, thread: other.id })

      yield* reply(approved)

      yield* play.expect(timeline).toHaveText(/Use feet/u)

      yield* play.expect(Locator.text('Use metres')).toBeAbsent()

      yield* openBoard

      yield* play.expect(direction).toHaveText(/Use metres/u)
    }),
  ))

test('replaces a numbered decision with its last condition edit and confirms retirement separately', () =>
  run(
    Effect.gen(function* () {
      const { play, openBoard, push, updates, reply } = yield* mount

      yield* push({ ...approved, decisions: [scoped, previous] })

      yield* play.click(HtmlLocator.role('button', { name: /Use metres/u }))

      yield* play.click(button('Change…'))

      yield* play.expect(condition).toHaveValue('Cutting stock')

      yield* play.type(condition, 'Drafting plans')

      yield* play.type(condition, 'Cutting stock')

      yield* play.expect(button('Replace D2')).toBeDisabled()

      expect(updates).toEqual([])

      const field = play.root.get(condition)

      yield* Effect.sync(() => {
        Locator.fire(field, 'input', { value: '  Cutting steel ' })

        Locator.fire(field, 'keydown', { key: 'Enter', ctrl: true })
      })

      yield* TestHost.settle

      expect(updates).toEqual([
        {
          project,
          thread,
          version: 'v2',
          change: {
            _tag: 'Replace',
            number: 2,
            text: {
              choice: 'Use metres',
              instead: 'feet',
              why: 'Consistent scaling',
              appliesWhen: 'Cutting steel',
            },
          },
        },
      ])

      yield* reply({
        ...approved,
        version: 'v3',
        decisions: [
          { ...scoped, number: 3, appliesWhen: 'Cutting steel', replaces: 2, source: null },
          { ...scoped, retired: true },
          previous,
        ],
      })

      yield* play.expect(timeline).toHaveText(/Changed · Now D3/u)

      yield* openBoard

      const replacement = Locator.inside(
        direction,
        HtmlLocator.role('button', {
          name: /Replaces D2.*Use metres.*Applies when: Cutting steel/su,
        }),
      )

      yield* play
        .expect(replacement)
        .toHaveText(/^Replaces D2Use metresApplies when: Cutting steelinstead of feet$/u)

      yield* play.click(replacement)

      yield* play.click(button('Retire…'))

      expect(updates.length).toBe(1)

      yield* play.click(button('Retire D3'))

      expect(updates.at(-1)).toEqual({
        project,
        thread,
        version: 'v3',
        change: { _tag: 'Retire', number: 3 },
      })
    }),
  ))

test('reviews a replacement with an inherited condition and clears only the condition on approval', () =>
  run(
    Effect.gen(function* () {
      const { play, push, reply, updates } = yield* mount

      yield* push({
        ...approved,
        decisions: [scoped, previous],
        proposal: { ...proposal, operation: 'Replace', target: 2 },
      })

      yield* play.expect(card).toHaveText(/Applies when: Cutting stock.*instead of feet/su)

      yield* play.click(button('Edit'))

      yield* play.expect(condition).toHaveValue('Cutting stock')

      yield* play.type(condition, ' ')

      yield* play.click(button('Replace D2'))

      expect(updates).toEqual([
        {
          project,
          thread,
          version: 'v2',
          change: {
            _tag: 'Accept',
            id: 'proposal',
            text: {
              choice: 'Use metres',
              instead: 'feet',
              why: 'Consistent scaling',
              appliesWhen: null,
            },
          },
        },
      ])

      yield* reply({
        ...approved,
        version: 'v3',
        decisions: [
          { ...standing, number: 3, appliesWhen: null, replaces: 2 },
          { ...scoped, retired: true },
          previous,
        ],
      })

      yield* play.expect(card).toBeAbsent()

      yield* play
        .expect(Locator.inside(timeline, HtmlLocator.role('button', { name: /Replaces D2/u })))
        .toHaveText(/Use metresNo conditioninstead of feet$/u)
    }),
  ))

test('keeps a proposed retirement reviewable when the source is outside the transcript', () =>
  run(
    Effect.gen(function* () {
      const { play, push, updates } = yield* mount

      yield* push({
        ...approved,
        proposal: {
          ...proposal,
          operation: 'Retire',
          target: 2,
          source: { ...source, sequence: 9 },
        },
      })

      yield* play.expect(card).toHaveText(/Retire D2\?/u)

      yield* play.expect(button('Edit')).toBeAbsent()

      yield* play.click(button('Retire D2'))

      expect(updates).toEqual([
        {
          project,
          thread,
          version: 'v2',
          change: {
            _tag: 'Accept',
            id: 'proposal',
            text: { choice: 'Use metres', instead: 'feet', why: 'Consistent scaling' },
          },
        },
      ])
    }),
  ))

test('forgetting a retired decision requires a separate explicit confirmation', () =>
  run(
    Effect.gen(function* () {
      const { play, openBoard, push, updates } = yield* mount

      yield* push(approved)

      yield* openBoard

      yield* play.click(button('1 retired'))

      yield* play.click(HtmlLocator.role('button', { name: /Use feet/u }))

      yield* play.click(button('Forget…'))

      expect(updates).toEqual([])

      yield* play.click(button('Forget D1'))

      expect(updates).toEqual([
        { project, thread, version: 'v2', change: { _tag: 'Forget', number: 1 } },
      ])
    }),
  ))

test('keeps an edited suggestion open when the server does not support decision updates', () =>
  run(
    Effect.gen(function* () {
      const { play, push, updates } = yield* mountWith(live(listed), true)

      yield* push(snapshot)

      yield* play.click(button('Edit'))

      yield* play.type(condition, 'Cutting stock')

      yield* play.click(approve)

      yield* play.expect(card).toHaveText(/The Harness server is older than this page/u)

      yield* play.expect(condition).toHaveValue('Cutting stock')

      expect(updates).toEqual([])
    }),
  ))

test('a broken save response leaves the suggestion open with an error instead of closing the app', () =>
  run(
    Effect.gen(function* () {
      const { play, push, reply } = yield* mount

      yield* push(snapshot)

      yield* play.click(approve)

      yield* reply('Broken')

      yield* play.expect(card).toHaveText(/Could not save this change/u)

      yield* play.expect(timeline).toExist()
    }),
  ))

test('acknowledging an origin notice preserves a new proposal published before the receipt', () =>
  run(
    Effect.gen(function* () {
      const { play, push, reply, updates } = yield* mount
      const view = { ...approved, decisions: [standing, { ...previous, source }] }
      const notice = { ...view, notices: [{ number: 1, replacement: 2 }] }

      yield* push(notice)

      yield* play.click(button('Dismiss notice for D1'))

      yield* push({ ...notice, proposal })

      yield* reply(view)

      yield* play.expect(button('Dismiss notice for D1')).toBeAbsent()

      yield* play.expect(approve).toBeEnabled()

      expect(updates).toEqual([
        { project, thread, version: 'v2', change: { _tag: 'Acknowledge', number: 1 } },
      ])
    }),
  ))

test('a frame read before an acknowledgment cannot restore its notice after the receipt', () =>
  run(
    Effect.gen(function* () {
      const { play, push, reply } = yield* mount
      const origin = { ...previous, source }
      const view = { ...approved, decisions: [standing, origin, { ...origin, number: 3 }] }
      const later = { number: 3, replacement: null }
      const notice = { ...view, notices: [{ number: 1, replacement: 2 }, later] }

      yield* push(notice)

      yield* play.click(button('Dismiss notice for D1'))

      yield* reply({ ...view, notices: [later] })

      yield* play.expect(button('Dismiss notice for D3')).toBeEnabled()

      yield* push({ ...notice, proposal })

      yield* play.expect(button('Dismiss notice for D1')).toBeAbsent()

      yield* play.expect(button('Dismiss notice for D3')).toBeEnabled()

      yield* play.expect(approve).toBeEnabled()
    }),
  ))

test('a late dismissal receipt keeps a newer suggestion of the same version on screen', () =>
  run(
    Effect.gen(function* () {
      const { play, push, reply, updates } = yield* mount

      yield* push(snapshot)

      yield* play.click(button('Dismiss'))

      yield* push({ ...snapshot, proposal: { ...proposal, id: 'newer', choice: 'Use litres' } })

      yield* reply({ ...snapshot, proposal: null })

      yield* play.expect(card).toHaveText(/Use litres/u)

      yield* play.expect(approve).toBeEnabled()

      expect(updates.map(({ change }) => change)).toEqual([{ _tag: 'Dismiss', id: 'proposal' }])
    }),
  ))

test('keeps the text of an edit through a lost connection and saves only after the decisions return', () =>
  run(
    Effect.gen(function* () {
      const dropped = yield* Deferred.make<never, WorkspaceError>()
      const restored = yield* Deferred.make<void>()
      let connections = 0

      const { play, push, updates } = yield* mountWith(
        Stream.suspend(() => {
          connections++

          return connections === 1
            ? Stream.concat(Stream.succeed(listed), Stream.fromEffect(Deferred.await(dropped)))
            : Stream.concat(Stream.drain(Stream.fromEffect(Deferred.await(restored))), live(listed))
        }),
      )

      yield* push(snapshot)

      yield* play.click(button('Edit'))

      yield* play.type(choice, 'Use millimetres')

      yield* Deferred.fail(dropped, new WorkspaceError({ reason: 'Unavailable' }))

      yield* TestHost.settle

      yield* play.expect(choice).toHaveValue('Use millimetres')

      yield* play.expect(approve).toBeDisabled()

      yield* TestClock.adjust('10 seconds')

      yield* Deferred.succeed(restored, undefined)

      yield* TestHost.settle

      yield* play.expect(approve).toBeDisabled()

      yield* push(snapshot)

      yield* play.expect(choice).toHaveValue('Use millimetres')

      yield* play.click(approve)

      expect(updates).toMatchObject([
        { change: { _tag: 'Accept', text: { choice: 'Use millimetres' } } },
      ])
    }),
  ))
