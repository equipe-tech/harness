import { expect, test } from 'bun:test'

import type { Transcript } from '../transcript.ts'
import { keepsWake } from './waiting.ts'

const sending = (input: string): Transcript => ({
  calls: [
    {
      name: 'message_thread',
      nested: false,
      input,
      outcome: 'Completed',
      message: '',
      output: '{"request":"request:1","status":"queued"}',
    },
  ],
  answer: '',
  ended: true,
  responses: 1,
  outputTokens: 0,
})

test('a request without notify keeps the wake only where the tested build wakes by default', () => {
  const omitted = sending('{"thread":"checkout-client","text":"Which calls?"}')
  const asked = sending('{"thread":"checkout-client","text":"Which calls?","notify":true}')
  const refused = sending('{"thread":"checkout-client","text":"Which calls?","notify":false}')

  expect([omitted, asked, refused].map((sent) => keepsWake(sent, false))).toEqual([
    false,
    true,
    false,
  ])

  expect([omitted, asked, refused].map((sent) => keepsWake(sent, true))).toEqual([
    true,
    true,
    false,
  ])
})
