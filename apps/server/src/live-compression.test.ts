import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { workspaceSocketPath } from '@harness/contracts/workspace-rpc'
import { Effect, Redacted, Stream } from 'effect'

import { access, setup, watch } from './attachments.fixture.ts'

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

const serverFrame = (bytes: Buffer) => {
  const marker = (bytes[1] ?? 0) & 0x7f
  const header = marker === 127 ? 10 : marker === 126 ? 4 : 2

  if (bytes.length < header) {
    return undefined
  }

  const length =
    marker === 127
      ? Number(bytes.readBigUInt64BE(2))
      : marker === 126
        ? bytes.readUInt16BE(2)
        : marker

  if (bytes.length < header + length) {
    return undefined
  }

  return { compressed: ((bytes[0] ?? 0) & 0x40) !== 0, length }
}

const firstLiveFrame = (url: URL, id: ThreadId) =>
  Effect.callback<NonNullable<ReturnType<typeof serverFrame>>>((resume) => {
    let received = Buffer.alloc(0)
    let upgraded = false

    const connection = Bun.connect({
      hostname: url.hostname,
      port: Number(url.port),
      socket: {
        open: (socket) => {
          socket.write(handshake(url))
        },
        data: (socket, chunk) => {
          received = Buffer.concat([received, chunk])

          const end = received.indexOf('\r\n\r\n')

          if (!upgraded && end >= 0) {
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

          const frame = upgraded ? serverFrame(received) : undefined

          if (frame) {
            socket.end()

            resume(Effect.succeed(frame))
          }
        },
      },
    })

    return Effect.promise(async () => (await connection).end())
  })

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

    const large = yield* firstLiveFrame(url, id)
    const small = yield* firstLiveFrame(url, other)

    expect(large.compressed).toBe(true)
    expect(large.length).toBeLessThan(text.length / 10)
    expect(small.compressed).toBe(false)

    const [thread] = yield* watch(url, id).pipe(Stream.take(1), Stream.runCollect)

    expect(thread?.timeline).toMatchObject([{ _tag: 'Message', role: 'User', text }])
  }).pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
