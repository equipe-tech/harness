import { expect, test } from 'bun:test'

import { draftReply } from './draft-reply.ts'
import { manualSchedule } from './manual-schedule.fixture.ts'

const replyPort = () => {
  const events = new Array<boolean | null | 'Closed'>()

  return {
    events,
    postMessage: (saved: boolean | null) => events.push(saved),
    close: () => events.push('Closed'),
  }
}

test('a pairing page has no draft to flush, unlike an editor that failed to save', async () => {
  const pairing = replyPort()
  const editor = replyPort()

  draftReply()(pairing)

  draftReply(() => Promise.resolve(false))(editor)

  await Promise.resolve()

  expect(pairing.events).toEqual([null, 'Closed'])
  expect(editor.events).toEqual([false, 'Closed'])
})

test('a blocked save releases the expired port and finishes for a later close', async () => {
  const clock = manualSchedule()
  const write = Promise.withResolvers<boolean>()
  const first = replyPort()
  const second = replyPort()
  let attempts = 0

  const flush = () => {
    attempts += 1

    return write.promise
  }

  const reply = draftReply(flush, clock.schedule)

  reply(first)

  clock.advance(2000)

  expect(first.events).toEqual(['Closed'])

  reply(second)

  write.resolve(true)

  await write.promise

  expect(attempts).toBe(1)
  expect(second.events).toEqual([true, 'Closed'])
  expect(first.events).toEqual(['Closed'])
})
