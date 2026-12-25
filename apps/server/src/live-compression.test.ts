import { expect, test } from 'bun:test'
import { connect } from 'node:net'
import { constants, inflateRawSync } from 'node:zlib'

import { BunServices } from '@effect/platform-bun'
import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { workspaceSocketPath } from '@harness/contracts/workspace-rpc'
import { Effect, Redacted } from 'effect'

import { access, setup } from './attachments.fixture.ts'

const handshake = (url: URL) =>
  [
    `GET ${workspaceSocketPath} HTTP/1.1`,
    `Host: ${url.host}`,
    `Origin: ${url.origin}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${btoa('the sample nonce')}`,
    'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Extensions: permessage-deflate',
    '\r\n',
  ].join('\r\n')

const maskedText = (text: string) => {
  const payload = Buffer.from(text)

  return Buffer.concat([
    Buffer.from([0x81, 0xfe, payload.length >> 8, payload.length & 0xff, 0, 0, 0, 0]),
    payload,
  ])
}

const messageIn = (bytes: Buffer) => {
  const [first = 0, second = 0] = bytes
  const header = second === 127 ? 10 : second === 126 ? 4 : 2

  if (bytes.length < header) {
    return undefined
  }

  const length =
    second === 127
      ? Number(bytes.readBigUInt64BE(2))
      : second === 126
        ? bytes.readUInt16BE(2)
        : second

  if (bytes.length < header + length) {
    return undefined
  }

  expect(first & 0x8f).toBe(0x81)

  const compressed = (first & 0x40) !== 0
  const payload = bytes.subarray(header, header + length)

  const text = compressed
    ? inflateRawSync(payload, { finishFlush: constants.Z_SYNC_FLUSH })
    : payload

  return { compressed, length, reply: JSON.parse(text.toString()) }
}

const firstReply = async (url: URL, id: ThreadId) => {
  const socket = connect(Number(url.port), url.hostname)
  let received = Buffer.alloc(0)
  let upgraded = false

  socket.write(handshake(url))

  for await (const chunk of socket) {
    received = Buffer.concat([received, chunk])

    const end = received.indexOf('\r\n\r\n')

    if (!upgraded && end >= 0) {
      expect(received.subarray(0, end).toString()).toMatch(
        /^HTTP\/1\.1 101 [^]*sec-websocket-extensions: permessage-deflate/iu,
      )

      upgraded = true

      received = received.subarray(end + 4)

      socket.write(
        maskedText(
          JSON.stringify({
            _tag: 'Request',
            id: '1',
            tag: 'WatchThread',
            payload: { id },
            headers: [['authorization', `Bearer ${Redacted.value(access)}`]],
          }),
        ),
      )
    }

    const message = upgraded ? messageIn(received) : undefined

    if (message) {
      return message
    }
  }

  throw new Error('The connection ended before the first reply.')
}

test('a large live frame crosses the socket compressed and a small one unchanged', () =>
  Effect.gen(function* () {
    const { url, store, id, other } = yield* setup()
    const inputId = InputId.make('typed')
    const text = 'The next step reads the saved history. '.repeat(4000)

    yield* store.appendBatch(id, [
      {
        _tag: 'InputQueued',
        inputId,
        text,
        delivery: 'FollowUp',
        attachments: [],
        mentions: [],
      },
      { _tag: 'InputAccepted', inputId, runId: RunId.make('sent') },
    ])

    const large = yield* Effect.promise(() => firstReply(url, id))
    const small = yield* Effect.promise(() => firstReply(url, other))

    expect(large.compressed).toBe(true)
    expect(large.length).toBeLessThan(text.length / 10)

    expect(large.reply).toMatchObject({
      requestId: '1',
      values: [
        { _tag: 'Detail', thread: { id, timeline: [{ _tag: 'Message', role: 'User', text }] } },
      ],
    })

    expect(small.compressed).toBe(false)

    expect(small.reply).toMatchObject({
      requestId: '1',
      values: [{ _tag: 'Detail', thread: { id: other, timeline: [] } }],
    })
  }).pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
