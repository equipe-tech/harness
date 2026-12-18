import type { ThreadEvent } from '@harness/contracts/thread-event'

import type { History } from './model-context-histories.ts'
import { makeSyntheticText } from './model-context-synthetic-text.ts'

const disorderSeed = 0x5e_9e_9c_e5

export const disorderHistory = (history: History, moves: number): History => {
  if (moves === 0 || history.events.length < 2) {
    return history
  }

  const random = makeSyntheticText(disorderSeed)
  const events: Array<ThreadEvent> = [...history.events]

  for (let move = 0; move < Math.min(moves, events.length); move += 1) {
    const from = random.between(0, events.length - 2)
    const to = Math.min(events.length - 1, from + random.between(1, 8))
    const [event] = events.splice(from, 1)

    if (event !== undefined) {
      events.splice(to, 0, event)
    }
  }

  return { ...history, events }
}
