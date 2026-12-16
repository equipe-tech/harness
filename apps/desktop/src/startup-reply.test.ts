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
    confirmUpgrade: () => {
      events.push('confirm')

      return decision.promise
    },
    restart: () => events.push('restart'),
    reportFailure: () => events.push('error'),
  })

  return { events, decision, reply }
}

const offer = JSON.stringify({ link: '/pair', socket: '/old', owned: false, upgrade: true })

test('declining a pending upgrade quits without restarting or opening the old pairing link', async () => {
  const { events, decision, reply } = setup()
  const pending = reply(offer)

  expect(events).toEqual(['confirm'])

  decision.resolve(false)

  await pending

  expect(events).toEqual(['confirm', 'quit'])
})

test('a failed replacement ends the confirmed upgrade without a second prompt', async () => {
  const { events, decision, reply } = setup()

  decision.resolve(true)

  await reply(offer)

  await reply(JSON.stringify({ upgradeFailure: 'mismatch' }))

  expect(events).toEqual(['confirm', 'restart', 'error', 'quit'])
})
