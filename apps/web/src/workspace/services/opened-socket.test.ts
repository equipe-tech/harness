import { expect, test } from 'bun:test'

import { Effect, Layer } from 'effect'
import { Socket } from 'effect/socket'
import { HtmlScheduler } from 'effect/ui/html'

import { openedSocketLayer } from './opened-socket.ts'

class ConnectingSocket extends EventTarget {
  readyState = 0
  private connecting = false

  constructor(private readonly outcome: 'open' | 'close') {
    super()
  }

  override addEventListener(...listener: Parameters<EventTarget['addEventListener']>) {
    super.addEventListener(...listener)

    if (this.connecting) {
      return
    }

    this.connecting = true

    queueMicrotask(() => {
      this.readyState = this.outcome === 'open' ? 1 : 3

      this.dispatchEvent(new Event(this.outcome))
    })
  }

  close() {
    this.readyState = 3
  }

  send() {}
}

const connected = (outcome: 'open' | 'close') =>
  Effect.gen(function* () {
    const socket = yield* Socket.Socket

    return yield* Effect.scoped(Effect.as(socket.reader, 'Connected'))
  }).pipe(
    Effect.catchTag('SocketError', ({ reason }) => Effect.succeed(reason._tag)),
    Effect.provide(
      openedSocketLayer('ws://workspace').pipe(
        Layer.provide(
          Layer.succeed(Socket.WebSocketConstructor, () => new ConnectingSocket(outcome)),
        ),
      ),
    ),
    Effect.provide(HtmlScheduler.layer({ budget: 0 })),
    Effect.runPromise,
  )

test('connects when the socket opens while the page is busy', async () => {
  expect(await connected('open')).toBe('Connected')
})

test('reports a connection that closes before it opens', async () => {
  expect(await connected('close')).toBe('SocketOpenError')
})
