import { expect, test } from 'bun:test'

import { Effect, Fiber, Layer } from 'effect'
import { Socket } from 'effect/socket'
import { TestClock } from 'effect/testing'
import { HtmlScheduler } from 'effect/ui/html'

import { openedSocketLayer } from './opened-socket.ts'

type Outcome = 'open' | 'close' | 'silence'

class ConnectingSocket extends EventTarget {
  readyState = 0
  private connecting = false

  constructor(private readonly outcome: Outcome) {
    super()
  }

  override addEventListener(...listener: Parameters<EventTarget['addEventListener']>) {
    super.addEventListener(...listener)

    if (this.connecting || this.outcome === 'silence') {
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

const connected = (created: ConnectingSocket) =>
  Effect.gen(function* () {
    const socket = yield* Socket.Socket

    return yield* Effect.scoped(Effect.as(socket.reader, 'Connected'))
  }).pipe(
    Effect.catchTag('SocketError', ({ reason }) =>
      Effect.succeed(reason._tag === 'SocketOpenError' ? reason.kind : reason._tag),
    ),
    Effect.provide(
      openedSocketLayer('ws://workspace').pipe(
        Layer.provide(Layer.succeed(Socket.WebSocketConstructor, () => created)),
      ),
    ),
  )

const onBusyPage = <A>(effect: Effect.Effect<A>) =>
  effect.pipe(
    Effect.provide([HtmlScheduler.layer({ budget: 0 }), TestClock.layer()]),
    Effect.runPromise,
  )

test('connects when the socket opens while the page is busy', async () => {
  expect(await onBusyPage(connected(new ConnectingSocket('open')))).toBe('Connected')
})

test('reports a connection that closes before it opens without waiting for the deadline', async () => {
  expect(await onBusyPage(connected(new ConnectingSocket('close')))).toBe('Unknown')
})

test('gives up on a silent connection after ten seconds and closes it', async () => {
  const silent = new ConnectingSocket('silence')

  const outcome = await onBusyPage(
    Effect.gen(function* () {
      const attempt = yield* Effect.forkChild(connected(silent))

      yield* TestClock.adjust('10 seconds')

      return yield* Fiber.join(attempt)
    }),
  )

  expect(outcome).toBe('Timeout')
  expect(silent.readyState).toBe(3)
})
