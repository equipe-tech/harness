import { expect, test } from 'bun:test'

import { Effect } from 'effect'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { AppMessage } from './app-state.ts'
import { asking, mountRoom, roomProps, runRoom, target } from './App.room-questions.fixture.ts'
import { button } from './button-locator.fixture.ts'

const a = asking('API', 2)
const b = asking('Billing', 1)
const props = roomProps(a, [a, b])

const field = HtmlLocator.role('textbox', { name: 'Your own answer' })
const room = HtmlLocator.role('complementary', { name: 'Room' })
const thread = HtmlLocator.role('main')
const submit = button('Submit')

test('turning the room off interrupts its submission and returns the draft to the thread', () =>
  runRoom(
    Effect.gen(function* () {
      const covered = { ...props, initial: { ...props.initial, overlaidPanel: true } }
      const { play, requests } = yield* mountRoom(covered)

      yield* play.type(Locator.inside(room, field), 'Keep this')

      yield* play.click(submit)

      yield* play.expect(Locator.inside(room, button('Submitting…'))).toBeDisabled()

      play.root.setProps({ ...covered, watched: { _tag: 'Off' } })

      yield* play.expect(button('Turn on room')).toExist()

      yield* play.expect(Locator.inside(thread, field)).toHaveValue('Keep this')

      yield* play.click(submit)

      expect(play.root.model()?.rooms).toMatchObject({ question: 'First', answering: null })
      expect(requests).toHaveLength(2)
      expect(requests[1]?.inputId).toBe(requests[0]?.inputId)
    }),
  ))

test.each([AppMessage.PickedThread({ id: b.id }), AppMessage.StartedChat({})])(
  'an interrupted thread answer is available in the covering room after $_tag',
  (leave) =>
    runRoom(
      Effect.gen(function* () {
        const { play, requests } = yield* mountRoom(props)

        yield* play.type(Locator.inside(thread, field), 'Retry this')

        yield* play.click(submit)

        play.root.send(AppMessage.OpenedSettings())

        yield* play.expect(Locator.inside(thread, button('Submitting…'))).toBeDisabled()

        play.root.send(AppMessage.OpenedInbox())

        yield* play.expect(Locator.inside(thread, button('Submitting…'))).toBeDisabled()

        expect(play.root.model()?.rooms.threadAnswer?.thread).toBe(a.id)

        play.root.send(AppMessage.ClosedInbox())

        play.root.send(leave)

        yield* play.expect(Locator.inside(thread, button('Submitting…'))).toBeAbsent()

        play.root.send(AppMessage.PickedThread({ id: a.id }))

        play.root.setProps(props)

        yield* TestHost.settle

        play.root.send(AppMessage.ChangedPanelOverlay({ overlaid: true }))

        play.root.send(AppMessage.OpenedRoom({ ...target, from: 'Thread' }))

        yield* play.expect(Locator.inside(room, field)).toHaveValue('Retry this')

        yield* play.click(Locator.inside(room, submit))

        expect(requests).toHaveLength(2)
        expect(requests[1]?.inputId).toBe(requests[0]?.inputId)
      }),
    ),
)
