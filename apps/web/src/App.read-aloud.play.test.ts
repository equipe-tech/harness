import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, Layer } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { TestClock } from 'effect/testing'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { run } from './app-play.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { button } from './button-locator.fixture.ts'
import { cloudVoice, fakeSpeech, samantha } from './read-aloud/speech-engine.test-utils.ts'
import { DeviceSpeech } from './read-aloud/speech-engine.ts'
import {
  otherId,
  otherThread,
  parentId,
  parentThread,
  sideChatServer,
} from './side-chats.test-utils.ts'

const main = HtmlLocator.role('main')
const bar = HtmlLocator.role('group', { name: 'Read aloud' })
const sideChat = HtmlLocator.role('region', { name: 'Side chats' })

const reply = (sequence: number, text: string) =>
  ({ _tag: 'Message', sequence, role: 'Assistant', text, sentAt: null }) as const

const question = (sequence: number) =>
  ({ _tag: 'Message', sequence, role: 'User', text: 'Next?', sentAt: null }) as const

const thread: ThreadDetail = {
  ...parentThread,
  sequence: 4,
  timeline: [
    question(1),
    reply(2, 'Totals round half to even.'),
    question(3),
    reply(4, 'Ship it.'),
  ],
}

const side: ThreadDetail = {
  ...parentThread,
  id: ThreadId.make('side'),
  title: 'Why half to even?',
  status: 'Idle',
  coordinator: parentId,
  sideChat: { access: 'ReadOnly' },
  timeline: [question(1), reply(2, 'It has no bias.')],
}

const opened = (speech = fakeSpeech(), threads = [thread, side, otherThread]) =>
  Effect.gen(function* () {
    const server = yield* sideChatServer(threads)

    const play = yield* HtmlPlay.make(
      server
        .app(KeyValueStore.layerMemory)
        .pipe(Component.provide(Layer.succeed(DeviceSpeech, speech.engine))),
      { selected: parentId },
    )

    yield* play.expect(Locator.inside(main, Locator.attr('data-entry', '1'))).toExist()

    return { ...server, play, speech }
  })

const readButton = (entry: number, name = 'Read aloud') =>
  Locator.inside(Locator.attr('data-entry', String(entry)), button(name))

test('reads one response at a time, with pause, resume and stop', () =>
  run(
    Effect.gen(function* () {
      const { play, speech } = yield* opened()

      yield* play.expect(bar).toBeAbsent()

      yield* play.click(readButton(2))

      yield* play.expect(bar).toHaveText(/Preparing to read/u)

      speech.start()

      yield* play.expect(bar).toHaveText(/Reading aloud/u)

      yield* play.click(Locator.inside(bar, button('Pause reading')))

      yield* play.expect(bar).toHaveText(/Paused/u)

      expect(speech.calls.at(-1)).toBe('pause')

      yield* play.click(readButton(2, 'Resume reading'))

      yield* play.expect(bar).toHaveText(/Reading aloud/u)

      yield* play.click(readButton(4))

      yield* play.expect(readButton(4, 'Stop reading')).toExist()

      yield* play.expect(readButton(2)).toExist()

      expect(speech.speaking()).toEqual(['Ship it.'])

      yield* play.click(Locator.inside(bar, button('Stop reading')))

      yield* play.expect(bar).toBeAbsent()

      expect(speech.speaking()).toEqual([])
    }),
  ))

test('returns the button to its first state when the response ends', () =>
  run(
    Effect.gen(function* () {
      const { play, speech } = yield* opened()

      yield* play.click(readButton(4))

      yield* play.expect(readButton(4, 'Stop reading')).toExist()

      speech.finish()

      yield* play.expect(readButton(4)).toExist()

      yield* play.expect(bar).toBeAbsent()
    }),
  ))

test('stops when the thread of the response is left', () =>
  run(
    Effect.gen(function* () {
      const { play, speech } = yield* opened()

      yield* play.click(readButton(2))

      expect(speech.speaking()).toHaveLength(1)

      play.root.send(AppMessage.PickedThread({ id: otherId }))

      yield* play.expect(main).toExist()

      expect(speech.speaking()).toEqual([])
    }),
  ))

test('reads a side chat beside its thread and stops when the side chat closes', () =>
  run(
    Effect.gen(function* () {
      const { play, speech } = yield* opened()

      play.root.send(AppMessage.OpenedSideChat({ id: side.id }))

      yield* play.expect(main).toExist()

      yield* play.click(Locator.inside(sideChat, button('Read aloud')))

      yield* play.expect(Locator.inside(sideChat, bar)).toExist()

      yield* play.expect(Locator.inside(main, bar)).toBeAbsent()

      expect(speech.speaking()).toEqual(['It has no bias.'])

      play.root.send(AppMessage.ClosedWorkerPanel())

      yield* play.expect(main).toExist()

      expect(speech.speaking()).toEqual([])
    }),
  ))

test('offers no reading for a response that is still being written', () =>
  run(
    Effect.gen(function* () {
      const { play } = yield* opened(fakeSpeech(), [
        { ...thread, timeline: [question(1)], streaming: 'Totals round' },
      ])

      yield* play.expect(button('Read aloud')).toBeAbsent()
    }),
  ))

test('explains that no local voice exists, and never uses a remote voice', () =>
  run(
    Effect.gen(function* () {
      const { play, speech } = yield* opened(fakeSpeech([cloudVoice]))

      yield* play.click(readButton(2))

      yield* TestClock.adjust('2 seconds')

      yield* play
        .expect(HtmlLocator.role('alert'))
        .toHaveText('This device has no voice to read with. Install one in the system settings.')

      expect(speech.spoken).toEqual([])

      yield* play.click(button('Dismiss'))

      yield* play.expect(HtmlLocator.role('alert')).toBeAbsent()
    }),
  ))

test('explains that a response of code alone has nothing to read', () =>
  run(
    Effect.gen(function* () {
      const { play } = yield* opened(fakeSpeech(), [
        { ...thread, timeline: [question(1), reply(4, '```ts\nrun()\n```')] },
      ])

      yield* play.click(readButton(4))

      yield* play
        .expect(HtmlLocator.role('alert'))
        .toHaveText('This response has no text to read aloud.')
    }),
  ))

test('changes the speed while reading, from the last word, and keeps it as the preference', () =>
  run(
    Effect.gen(function* () {
      const { play, speech } = yield* opened(fakeSpeech([samantha]))

      yield* play.click(readButton(2))

      speech.say('half')

      yield* play.click(HtmlLocator.role('combobox', { name: 'Reading speed, 1×' }))

      yield* play.click(HtmlLocator.role('option', { name: '1.5×' }))

      yield* play.expect(HtmlLocator.role('combobox', { name: 'Reading speed, 1.5×' })).toExist()

      expect(speech.speaking()).toEqual(['half to even.'])
      expect(speech.spoken.at(-1)?.speed).toBe(1.5)
    }),
  ))
