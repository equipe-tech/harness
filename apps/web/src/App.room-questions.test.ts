import { expect, test } from 'bun:test'

import { ToolCallId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect, Schema } from 'effect'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { AppMessage } from './app-state.ts'
import {
  asking,
  listing,
  mountRoom,
  roomProps,
  runRoom as run,
  target,
} from './App.room-questions.fixture.ts'
import { button } from './button-locator.fixture.ts'
import { DraftImage, ImageKey } from './workspace/attachment-draft.ts'
import { roomKey } from './workspace/room-panel.ts'
import { blankDraft } from './workspace/thread-draft.ts'

const a = asking('API', 2)
const b = asking('Billing', 1)
const higher = asking('Checkout', 3)
const outside: ThreadDetail = { ...asking('Outside', 5), group: { id: 'elsewhere', name: 'Other' } }
const { pendingQuestion: _pending, ...idle } = outside
const other: ThreadDetail = { ...idle, status: 'Idle', alert: null }
const lostA = AppMessage.LostRoomQuestion({ thread: a.id, sequence: 4 })
const answerA = { thread: a.id, toolCallId: ToolCallId.make('ask-API-4') }

const api = button(/^API, Waiting/u)
const billing = button(/^Billing, Waiting/u)
const submit = button('Submit')
const field = HtmlLocator.role('textbox', { name: 'Your own answer' })
const postgres = HtmlLocator.role('checkbox', { name: /Postgres/u })
const room = HtmlLocator.role('complementary')
const thread = HtmlLocator.role('main')
const status = Locator.inside(room, HtmlLocator.role('status'))

const mounted = (props = roomProps(other, [a, b, other])) => mountRoom(props)

test('moves a choice and free text from the panel to the thread without touching its image', () =>
  run(
    Effect.gen(function* () {
      const props = roomProps(other, [a, b, other])

      const image = DraftImage.Uploading({
        file: new File(['image'], 'queue.png', { type: 'image/png' }),
        key: ImageKey.make('queue'),
      })

      const { play, gate, requests } = yield* mounted({
        ...props,
        initial: { ...props.initial, drafts: { [a.id]: { ...blankDraft, images: [image] } } },
      })

      yield* play.expect(field).toHaveCount(1)

      yield* play.click(postgres)

      yield* play.type(field, 'also DuckDB')

      play.root.setProps({ ...props, thread: a })

      yield* play.expect(field).toHaveCount(1)

      yield* play.expect(Locator.inside(thread, field)).toHaveValue('also DuckDB')

      yield* play.expect(postgres).toHaveAttribute('aria-checked', 'true')

      yield* play.click(api)

      yield* play.expect(HtmlLocator.role('region', { name: 'Question' })).toBeFocused()

      yield* play.click(submit)

      yield* Deferred.succeed(gate, undefined)

      yield* TestHost.settle

      expect(requests[0]?.answer).toMatchObject({
        toolCallId: 'ask-API-4',
        reply: { _tag: 'Answered', answers: [{ choices: ['Postgres'], text: 'also DuckDB' }] },
      })

      expect(play.root.model()?.answerDrafts).toEqual({})
      expect(play.root.model()?.drafts[a.id]?.images).toEqual([image])
    }),
  ))

const covered = () => {
  const props = roomProps(a, [a, b, other])

  return { ...props, initial: { ...props.initial, overlaidPanel: true } }
}

const lostAnswer = AppMessage.LostRoomAnswer(answerA)
const settled = AppMessage.SettledRoomAnswer({ key: roomKey(target), ...answerA, accepted: true })

test('pins the sending card across earlier questions, row clicks and opening its thread until the list confirms', () =>
  run(
    Effect.gen(function* () {
      const { play, requests } = yield* mounted()

      const added = roomProps(other, [higher, a, b, other])

      yield* play.type(field, 'Keep me')

      play.root.setProps(added)

      play.root.send(AppMessage.OpenedRoomQuestion({ thread: higher.id, sequence: 4 }))

      yield* play.expect(Locator.inside(room, field)).toHaveValue('Keep me')

      yield* play.click(submit)

      const newest = asking('Database', 4)

      play.root.setProps(roomProps(a, [newest, higher, a, b, other]))

      play.root.send(AppMessage.OpenedRoomQuestion({ thread: newest.id, sequence: 4 }))

      play.root.send(lostA)

      play.root.send(lostAnswer)

      play.root.send(AppMessage.SettledRoomAnswer({ key: 'wrong', ...answerA, accepted: false }))

      yield* play.expect(field).toHaveCount(1)

      yield* play.expect(Locator.inside(room, button('Submitting…'))).toBeDisabled()

      yield* play.expect(billing).toHaveAttribute('aria-disabled', 'true')

      yield* play.fire(billing, 'click')

      yield* play.expect(Locator.inside(room, button('Submitting…'))).toBeDisabled()

      yield* play.fire(api, 'click')

      yield* play.expect(Locator.inside(room, button('Submitting…'))).toBeDisabled()

      yield* play.expect(Locator.inside(room, field)).toHaveValue('Keep me')

      expect(requests).toHaveLength(1)
      expect(play.root.model()?.rooms.answering).toEqual(answerA)

      const ended: ThreadDetail = {
        ...other,
        id: a.id,
        group: { id: 'group', name: 'Checkout' },
        title: 'API',
      }

      play.root.setProps({ ...roomProps(ended, [ended, b, higher, newest]), manual: true })

      yield* TestHost.settle

      play.root.send(lostA)

      play.root.send(settled)

      yield* play.expect(button(/^Database, Waiting/u)).toBeFocused()

      expect(play.root.model()?.answerDrafts).toEqual({})
      expect(play.root.model()?.rooms).toMatchObject({ question: 'First', answering: null })

      yield* play.click(billing)

      yield* play.expect(field).toHaveValue('')

      yield* play.expect(billing).toHaveAttribute('aria-expanded', 'true')
    }),
  ))

test.each([AppMessage.ClosedWorkerPanel(), AppMessage.OpenedWorkerOverview()])(
  'returns the same answer and submission identity to the thread after $_tag',
  (message) =>
    run(
      Effect.gen(function* () {
        const { play, requests } = yield* mounted(covered())

        yield* play.type(field, 'Retain my answer')

        yield* play.click(submit)

        play.root.send(message)

        yield* play.expect(Locator.inside(thread, field)).toHaveValue('Retain my answer')

        yield* play.click(submit)

        yield* TestHost.settle

        expect(play.root.model()?.rooms.answering).toBeNull()

        const lost = play.root
          .log()
          .flatMap((entry) =>
            entry._tag === 'Update' && entry.source._tag === 'Subscription' ? [entry.message] : [],
          )

        expect(lost.filter(Schema.is(AppMessage.cases.LostRoomAnswer))).toEqual([lostAnswer])
        expect(requests).toHaveLength(2)
        expect(requests[1]?.inputId).toBe(requests[0]?.inputId)
      }),
    ),
)

test('keeps the answer for retry when the user moves outside the group and back', () =>
  run(
    Effect.gen(function* () {
      const { play, requests } = yield* mounted(covered())

      yield* play.type(field, 'Retry')

      yield* play.click(submit)

      play.root.send(AppMessage.PickedThread({ id: other.id }))

      play.root.setProps(roomProps(other, [a, b, other]))

      yield* play.expect(room).toBeAbsent()

      play.root.send(AppMessage.PickedThread({ id: a.id }))

      play.root.setProps(roomProps(a, [a, b, other]))

      yield* play.expect(Locator.inside(thread, field)).toHaveValue('Retry')

      yield* play.click(submit)

      expect(requests).toHaveLength(2)
      expect(requests[1]?.inputId).toBe(requests[0]?.inputId)
    }),
  ))

const { group: _group, ...left } = a

test.each(['typing', 'submitting'])(
  'releases the panel when a member leaves while %s before its detail updates',
  (phase) =>
    run(
      Effect.gen(function* () {
        const props = covered()
        const { play } = yield* mounted(props)

        yield* play.type(field, 'Still here')

        if (phase === 'submitting') {
          yield* play.click(submit)
        }

        play.root.setProps({ ...props, workspace: listing([left, b, other]) })

        yield* play.expect(status).toHaveText('')

        yield* play.expect(Locator.inside(thread, field)).toHaveValue('Still here')

        play.root.send(settled)

        yield* play.expect(Locator.inside(room, field)).toHaveValue('')

        yield* play.expect(Locator.inside(thread, field)).toHaveValue('Still here')

        yield* play.expect(billing).toHaveAttribute('aria-expanded', 'true')

        expect(play.root.model()?.rooms.answering).toBeNull()
      }),
    ),
)

test('keeps a thread submission mounted under the overlay and unlocks the panel on rejection', () =>
  run(
    Effect.gen(function* () {
      const { play, gate } = yield* mounted(roomProps(a, [a, b]))

      yield* play.type(field, 'Pending')

      yield* play.click(submit)

      play.root.send(AppMessage.ChangedPanelOverlay({ overlaid: true }))

      yield* play.expect(field).toHaveCount(1)

      yield* play.expect(Locator.inside(thread, button('Submitting…'))).toBeDisabled()

      yield* play.expect(api).toHaveAttribute('aria-disabled', 'true')

      yield* Deferred.fail(gate, new WorkspaceError({ reason: 'Unavailable' }))

      yield* play.expect(Locator.inside(room, field)).toHaveValue('Pending')

      yield* play.expect(submit).toBeDisabled(false)

      yield* play.click(billing)

      yield* play.expect(billing).toHaveAttribute('aria-expanded', 'true')
    }),
  ))

test('an accepted panel answer leaves Inbox triage alone and focuses the room heading when nothing waits', () =>
  run(
    Effect.gen(function* () {
      const props = roomProps(a, [a, outside])

      const { play, gate } = yield* mounted({
        ...props,
        initial: { ...props.initial, overlaidPanel: true, selected: a.id, view: 'Inbox' },
      })

      yield* play.type(field, 'Answer')

      yield* play.click(submit)

      yield* Deferred.succeed(gate, undefined)

      yield* TestHost.settle

      expect(play.root.model()).toMatchObject({
        selected: a.id,
        inboxOpen: false,
        pendingAnswer: null,
        answerDrafts: {},
      })

      expect(play.root.model()?.rooms.answering).toEqual(answerA)

      const ended: ThreadDetail = { ...a, status: 'Running', alert: null }

      play.root.setProps(roomProps(ended, [ended, outside]))

      yield* TestHost.settle

      play.root.send(lostA)

      yield* play.expect(HtmlLocator.role('heading', { name: 'Checkout' })).toBeFocused()

      expect(play.root.model()?.selected).toBe(a.id)
      expect(play.root.model()?.rooms.answering).toBeNull()
    }),
  ))

test('a replacement question only takes focus from the retired form and never inherits its text', () =>
  run(
    Effect.gen(function* () {
      const { play } = yield* mounted()
      const next = asking('API', 2, 5)

      yield* play.type(field, 'Previous')

      yield* play.focus(field)

      play.root.setProps(roomProps(other, [next, b, other]))

      yield* TestHost.settle

      yield* play.expect(api).toBeFocused()

      yield* play.expect(status).toHaveText('API has a question. The question from API is closed.')

      yield* play.expect(field).toHaveValue('')

      yield* play.focus(billing)

      play.root.setProps(roomProps(other, [b, other]))

      yield* TestHost.settle

      yield* play.expect(status).toHaveText('API has a question. The question from API is closed.')

      yield* play.expect(billing).toBeFocused()
    }),
  ))

test('keeps the pending answer editable while offline, then releases all rows on refusal', () =>
  run(
    Effect.gen(function* () {
      const props = roomProps(other, [a, b, other])
      const { play, gate } = yield* mounted({ ...props, reconnecting: true })

      yield* play.type(field, 'Retry me')

      yield* play.expect(submit).toBeDisabled()

      play.root.setProps(props)

      yield* play.click(submit)

      yield* Deferred.fail(gate, new WorkspaceError({ reason: 'Unavailable' }))

      yield* play.expect(submit).toBeDisabled(false)

      yield* play.click(billing)

      yield* play.expect(field).toHaveValue('')

      yield* play.click(api)

      yield* play.expect(field).toHaveValue('Retry me')
    }),
  ))

const teamAsking = (team: 'Confirm' | 'DismissOnly'): ThreadDetail => ({
  ...a,
  ...(a.pendingQuestion && {
    pendingQuestion: {
      ...a.pendingQuestion,
      team,
      questions: [
        {
          question: 'Use the group "Checkout" for this team?',
          field: 'SingleChoice',
          options: [{ label: 'Use this group' }, { label: 'Keep it unchanged' }],
          preview: 'Reader 1 of 1',
        },
      ],
    },
  }),
})

test('a team approval refused after planning is disabled reloads as a proposal to dismiss', () =>
  run(
    Effect.gen(function* () {
      const { play, gate, requests } = yield* mounted(
        roomProps(other, [teamAsking('Confirm'), other]),
      )

      const approve = HtmlLocator.role('radio', { name: 'Use this group' })

      yield* play.click(approve)

      yield* play.click(submit)

      yield* Deferred.fail(gate, new WorkspaceError({ reason: 'Unavailable' }))

      yield* play.expect(HtmlLocator.role('alert')).toExist()

      expect(
        play.root.log().flatMap((entry) => (entry._tag === 'CommandEnded' ? [entry.name] : [])),
      ).toContain('workspace/RetryMemberQuestion')

      play.root.setProps(roomProps(other, [teamAsking('DismissOnly'), other]))

      yield* play.expect(approve).toBeAbsent()

      yield* play.expect(submit).toBeAbsent()

      yield* play.expect(HtmlLocator.role('alert')).toBeAbsent()

      yield* play.expect(Locator.inside(room, Locator.text('Reader 1 of 1'))).toExist()

      yield* play.click(button('Dismiss'))

      expect(requests.map(({ answer }) => answer)).toMatchObject([
        { toolCallId: 'ask-API-4', reply: { answers: [{ choices: ['Use this group'] }] } },
        { toolCallId: 'ask-API-4', reply: { _tag: 'Dismissed' } },
      ])
    }),
  ))

test('folds only the member list when large, keeps active rows and opens more finished members', () =>
  run(
    Effect.gen(function* () {
      const finished = Array.from(
        { length: 5 },
        (_, index) =>
          ({
            ...asking(`Work ${index}`, index),
            status: 'Done',
          }) satisfies ThreadDetail,
      )

      const working: ThreadDetail = {
        ...asking('Run', 6),
        status: 'Running',
        waitingFor: ['tests'],
      }

      const { play } = yield* mounted(roomProps(other, [a, working, ...finished, other]))
      const members = button('Members')
      const last = button('Work 0, Done · 3m')

      yield* play.expect(field).toHaveCount(1)

      yield* play.expect(members).toHaveAttribute('aria-expanded', 'false')

      yield* play.click(members)

      yield* play.expect(button('Run, Waiting for tests · 3m')).toExist()

      yield* play.expect(last).toBeAbsent()

      yield* play.click(button('Show 2 more'))

      yield* play.expect(last).toExist()

      yield* play.click(button('Show less'))

      yield* play.expect(last).toBeAbsent()
    }),
  ))

test.each(['list', 'reply'])(
  'a new question after our own answer is empty and announces only the new question, %s first',
  (first) =>
    run(
      Effect.gen(function* () {
        const { play, gate } = yield* mounted()
        const next = asking('API', 2, 6)
        const ended: ThreadDetail = { ...a, status: 'Running', alert: null }

        yield* play.type(field, 'Previous answer')

        yield* play.click(submit)

        if (first === 'reply') {
          yield* Deferred.succeed(gate, undefined)

          yield* TestHost.settle
        }

        play.root.setProps(roomProps(other, [ended, b, other]))

        yield* TestHost.settle

        yield* Deferred.succeed(gate, undefined)

        yield* play.expect(status).toHaveText('')

        expect(play.root.model()?.rooms.answering).toBeNull()
        expect(play.root.model()?.answerDrafts).toEqual({})

        play.root.setProps(roomProps(other, [next, b, other]))

        yield* play.expect(status).toHaveText('API has a question.')

        yield* play.click(api)

        yield* play.expect(field).toHaveCount(1)

        yield* play.expect(field).toHaveValue('')
      }),
    ),
)
