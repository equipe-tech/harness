import { expect, test } from 'bun:test'

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import {
  approved,
  listed,
  mountDecisionApp,
  other,
  previous,
  project,
  proposal,
  snapshot,
  source,
  standing,
  thread,
} from './app-decisions.test-utils.ts'
import { run } from './app-play.test-utils.ts'
import { edited } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { button } from './button-locator.fixture.ts'
import { live } from './workspace-rpc.test-utils.ts'

const mountWith = Effect.fnUntraced(function* (workspace = live(listed)) {
  const mounted = yield* mountDecisionApp({ workspace })

  const openBoard = Effect.suspend(() => {
    mounted.play.root.send(AppMessage.OpenedBoard())

    return mounted.play.expect(direction).toExist()
  })

  return { ...mounted, openBoard }
})

const mount = mountWith()

const timeline = HtmlLocator.role('region', { name: 'Conversation timeline' })
const direction = HtmlLocator.role('region', { name: 'Project decisions' })
const card = HtmlLocator.role('region', { name: 'Suggested decision' })
const choice = HtmlLocator.label('Decision')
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

      yield* push(snapshot)

      yield* play
        .expect(card)
        .toHaveText(/Use metric\..*Use metres.*instead of feet.*Consistent scaling/su)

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
            text: { choice: 'Use centimetres', instead: null, why: 'Consistent scaling' },
          },
        },
      ])

      yield* reply({ ...approved, decisions: [{ ...standing, choice: 'Use centimetres' }] })

      yield* play.expect(approve).toBeAbsent()

      yield* play.expect(timeline).toHaveText(/Use centimetres/u)

      yield* openBoard

      expect(watches).toEqual([{ thread, project: '/work/shop' }])
    }),
  ))

test('keeps retired decisions folded and appends a reference without replacing or sending a draft', () =>
  run(
    Effect.gen(function* () {
      const { play, openBoard, push } = yield* mount
      const draft = HtmlLocator.role('textbox', { name: 'Message draft' })

      yield* push(approved)

      yield* play.fire(draft, 'field-change', { detail: edited('Check precision.') })

      yield* openBoard

      yield* play.expect(Locator.text('Use feet')).toBeAbsent()

      yield* play.click(button('1 retired'))

      yield* play.expect(Locator.text('Changed · Now D2')).toExist()

      yield* play.expect(timeline).toHaveText(/^Use metric\.(?!.*Use feet).*Done\.$/su)

      const projectRow = Locator.inside(direction, button('Reference D2 in your message'))

      yield* play.click(projectRow)

      expect(play.root.model()?.drafts[thread]?.message.text).toBe(
        'Check precision.\n\nAbout D2: “Use metres”\n',
      )
    }),
  ))

test('refuses stale edits, refreshes on busy, and never rolls back a newer stream frame', () =>
  run(
    Effect.gen(function* () {
      const { play, push, reply, watches, updates } = yield* mount

      yield* push(snapshot)

      yield* play.click(button('Edit'))

      yield* play.type(choice, 'Use millimetres')

      yield* play.click(approve)

      yield* reply(new WorkspaceError({ reason: 'Busy' }))

      expect(watches).toEqual([
        { project, thread },
        { project, thread },
      ])

      yield* push({ ...snapshot, version: 'v2' })

      yield* play.expect(choice).toHaveValue('Use millimetres')

      yield* play.expect(approve).toBeDisabled()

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

test('changes a numbered decision only on confirmation, then confirms a retirement from the board', () =>
  run(
    Effect.gen(function* () {
      const { play, openBoard, push, updates, reply } = yield* mount

      yield* push(approved)

      yield* play.click(HtmlLocator.role('button', { name: /Use metres/u }))

      yield* play.click(button('Change…'))

      yield* play.expect(button('Replace D2')).toBeDisabled()

      yield* play.type(choice, 'Use kilometres')

      expect(updates).toEqual([])

      yield* play.click(button('Replace D2'))

      expect(updates).toEqual([
        {
          project,
          thread,
          version: 'v2',
          change: {
            _tag: 'Replace',
            number: 2,
            text: { choice: 'Use kilometres', instead: 'feet', why: 'Consistent scaling' },
          },
        },
      ])

      yield* reply({
        ...approved,
        version: 'v3',
        decisions: [
          { ...standing, number: 3, choice: 'Use kilometres', replaces: 2, source: null },
          { ...standing, retired: true },
          previous,
        ],
      })

      yield* play.expect(timeline).toHaveText(/Changed · Now D3/u)

      yield* openBoard

      yield* play.click(HtmlLocator.role('button', { name: /Use kilometres/u }))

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
