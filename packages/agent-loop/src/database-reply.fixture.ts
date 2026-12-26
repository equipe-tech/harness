import { Deferred, Effect, Queue } from 'effect'

import type { StartDatabaseWorker } from './database-pool.ts'
import type { WorkerResponse } from './database-protocol.ts'

type LostReply = 'Close' | 'Retire' | 'Unconfirmed'

export const delayedReply = Effect.gen(function* () {
  const deliveries = yield* Queue.unbounded<() => void>()
  const closed = yield* Deferred.make<void>()
  let held: 'Append' | 'Query' | undefined
  let lose: LostReply | undefined

  const retire = (channel: Worker, how: LostReply) => {
    if (how === 'Unconfirmed') {
      channel.addEventListener('close', (event) => event.stopImmediatePropagation(), { once: true })
    }

    if (how === 'Close') {
      channel.terminate()
    } else {
      channel.dispatchEvent(new ErrorEvent('error'))
    }

    channel.addEventListener('close', () => Deferred.doneUnsafe(closed, Effect.void), {
      once: true,
    })
  }

  const start: StartDatabaseWorker = (url, readonly) => {
    const channel = new Worker(url)

    channel.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
      if (lose && event.data._tag === 'Append') {
        event.stopImmediatePropagation()

        retire(channel, lose)

        lose = undefined

        return
      }

      if (event.data._tag === held && readonly === (held === 'Query')) {
        held = undefined

        event.stopImmediatePropagation()

        Queue.offerUnsafe(deliveries, () =>
          channel.dispatchEvent(new MessageEvent('message', { data: event.data })),
        )
      }
    })

    return channel
  }

  return {
    start,
    next: Queue.take(deliveries),
    closed: Deferred.await(closed),
    loseAppend: (how: LostReply) => {
      lose = how
    },
    hold: (tag: 'Append' | 'Query') => {
      held = tag
    },
  }
})
