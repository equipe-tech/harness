import { expect, test } from 'bun:test'

import {
  changedActivity,
  releasedActivity,
  settledThinking,
  startedActivity,
} from './steady-activity.ts'

const reading = { mark: 'Read', activity: 'Reading files' } as const
const running = { mark: 'Command', activity: 'Running a command' } as const
const thinking = { mark: 'Thinking', activity: 'Thinking' } as const

test('keeps an activity readable and then shows only the latest one', () => {
  const held = changedActivity(startedActivity(reading), running)

  expect(held.shown).toEqual(reading)

  expect(releasedActivity(held, running)).toEqual({ shown: running, held: true, revision: 1 })
})

test('skips a short pause between tools and shows thinking once it lasts', () => {
  const pause = releasedActivity(startedActivity(reading), thinking)

  expect(pause).toEqual({ shown: reading, held: false, revision: 0 })

  expect(changedActivity(pause, running).shown).toEqual(running)

  expect(settledThinking(pause, thinking).shown).toEqual(thinking)
})
