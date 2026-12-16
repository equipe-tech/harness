import { expect, test } from 'bun:test'

import { startupReply } from './startup-reply.ts'

const setup = () => {
  const events = new Array<string>()
  const decision = Promise.withResolvers<boolean>()

  const reply = startupReply({
    connect: async () => {
      events.push('pair')
    },
    quit: async () => {
      events.push('quit')
    },
    confirm: (action) => {
      events.push(`confirm ${action}`)

      return decision.promise
    },
    request: (action) => events.push(action),
    reportFailure: () => events.push('error'),
  })

  return { events, decision, reply }
}

const offer = JSON.stringify({ link: '/pair', socket: '/old', owned: false, upgrade: true })

test('declining a pending upgrade quits without restarting or opening the old pairing link', async () => {
  const { events, decision, reply } = setup()
  const pending = reply(offer)

  expect(events).toEqual(['confirm restart'])

  decision.resolve(false)

  await pending

  expect(events).toEqual(['confirm restart', 'quit'])
})

test('a failed replacement ends the confirmed upgrade without a second prompt', async () => {
  const { events, decision, reply } = setup()

  decision.resolve(true)

  await reply(offer)

  await reply(JSON.stringify({ upgradeFailure: 'mismatch' }))

  expect(events).toEqual(['confirm restart', 'restart', 'error', 'quit'])
})

test('retrying an inspection requests a fresh connection without authorizing a restart', async () => {
  const { events, decision, reply } = setup()

  decision.resolve(true)

  await reply(JSON.stringify({ inspectionFailed: true }))

  expect(events).toEqual(['confirm connect', 'connect'])
})

test('quitting after a failed inspection neither pairs nor changes the service', async () => {
  const { events, decision, reply } = setup()

  decision.resolve(false)

  await reply(JSON.stringify({ inspectionFailed: true }))

  expect(events).toEqual(['confirm connect', 'quit'])
})
