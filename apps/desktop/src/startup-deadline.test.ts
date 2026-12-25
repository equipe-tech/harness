import { expect, test } from 'bun:test'

import { manualSchedule } from './manual-schedule.fixture.ts'
import { startupDeadline } from './startup-deadline.ts'

const setup = () => {
  const clock = manualSchedule()
  const failures = new Array<string>()
  const deadline = startupDeadline(() => failures.push('failed'), clock.schedule)

  return { ...clock, deadline, failures }
}

test('a startup without a reply fails once after 45 seconds', () => {
  const { advance, deadline, failures } = setup()

  deadline.start()

  advance(44_999)

  expect(failures).toEqual([])

  advance(1)

  advance(660_000)

  expect(failures).toEqual(['failed'])
})

test('a history update suspends the deadline and allows 45 more seconds when it ends', () => {
  const { advance, deadline, failures } = setup()

  deadline.start()

  advance(44_000)

  deadline.update(true)

  advance(3_600_000)

  expect(deadline.updating()).toBe(true)

  deadline.update(false)

  advance(44_999)

  expect(failures).toEqual([])

  advance(1)

  advance(45_000)

  expect(failures).toEqual(['failed'])
})

test('a service has eleven minutes to start', () => {
  const { advance, deadline, failures } = setup()

  deadline.start()

  deadline.waitForService()

  advance(659_999)

  expect(failures).toEqual([])

  advance(1)

  expect(failures).toEqual(['failed'])
})

test('a finished startup never fails and leaves no update behind', () => {
  const { advance, deadline, failures } = setup()

  deadline.start()

  deadline.update(true)

  deadline.end()

  advance(660_000)

  expect(failures).toEqual([])

  expect(deadline.updating()).toBe(false)
})
