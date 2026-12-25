import { expect, test } from 'bun:test'

import { appShutdown } from './app-shutdown.ts'
import { manualSchedule } from './manual-schedule.fixture.ts'

const message = 'Could not open the local workspace. Check the server and restart Harness.'

const setup = (clean = true) => {
  const clock = manualSchedule()
  const events = new Array<string>()
  const ended = Promise.withResolvers<void>()

  const desktop = appShutdown(
    {
      stopServer: async (updating) => {
        events.push(updating ? 'stop update' : 'stop')

        return clean
      },
      incomplete: () => false,
      showErrorBox: (title, content) => events.push(`${title}: ${content}`),
      exit: (code) => {
        events.push(`exit ${code}`)

        ended.resolve()
      },
      quit: () => events.push('quit'),
    },
    clock.schedule,
  )

  return { ...clock, ...desktop, events, ended: ended.promise }
}

test('a startup that never pairs after an update shows one error and exits with code 1', async () => {
  const { advance, deadline, ended, events, shutdown } = setup()

  deadline.start()

  advance(44_000)

  deadline.update(true)

  advance(2000)

  deadline.update(false)

  advance(44_999)

  expect(events).toEqual([])

  advance(1)

  await ended

  await shutdown(true)

  expect(events).toEqual(['stop', `Harness: ${message}`, 'exit 1'])
})

test('quitting during an update quits without an error', async () => {
  const { deadline, events, shutdown } = setup()

  deadline.update(true)

  await shutdown(false)

  expect(events).toEqual(['stop update', 'quit'])
})

test('an update that fails while quitting shows the error', async () => {
  const { deadline, events, shutdown } = setup(false)

  deadline.update(true)

  await shutdown(false)

  expect(events).toEqual(['stop update', `Harness: ${message}`, 'exit 1'])
})
