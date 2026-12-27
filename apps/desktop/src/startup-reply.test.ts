import { expect, test } from 'bun:test'

import { startupReply } from './startup-reply.ts'

const setup = (paired = Promise.resolve()) => {
  const events = new Array<string>()
  const decision = Promise.withResolvers<boolean>()

  const reply = startupReply({
    waiting: () => events.push('waiting'),
    update: async (updating) => {
      events.push(updating ? 'updating' : 'updated')
    },
    connect: async () => {
      events.push('pair')

      await paired
    },
    connected: () => events.push('connected'),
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

test('a managed startup waits for the next reply without requesting a restart', async () => {
  const { events, reply } = setup()

  await reply(JSON.stringify({ starting: true }))

  expect(events).toEqual(['waiting'])

  await reply(JSON.stringify({ link: '/pair', socket: '/next', owned: false, upgrade: false }))

  expect(events).toEqual(['waiting', 'pair', 'connected'])
})

test('a connection is complete only after its page has loaded', async () => {
  const paired = Promise.withResolvers<void>()
  const { events, reply } = setup(paired.promise)

  const pending = reply(
    JSON.stringify({ link: '/pair', socket: '/open', owned: false, upgrade: false }),
  )

  await Promise.resolve()

  expect(events).toEqual(['pair'])

  paired.resolve()

  await pending

  expect(events).toEqual(['pair', 'connected'])
})

test('a history update keeps the startup open until the pairing link arrives', async () => {
  const { events, reply } = setup()

  await reply(JSON.stringify({ updating: true }))

  await reply(JSON.stringify({ updating: false }))

  await reply(JSON.stringify({ link: '/pair', socket: '/own', owned: true, upgrade: false }))

  expect(events).toEqual(['updating', 'updated', 'pair', 'connected'])
})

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

  await reply(JSON.stringify({ link: '/pair', socket: '/open', owned: false, upgrade: false }))

  expect(events).toEqual(['confirm connect', 'connect', 'pair', 'connected'])
})
