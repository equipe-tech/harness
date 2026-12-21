import { Console, Effect } from 'effect'

import { replacementOffset } from '../src/thread-watch.ts'
import { distribution } from './thread-history-measures.ts'

const linearOffset = (previous: string, next: string) => {
  let offset = 0

  while (
    offset < previous.length &&
    offset < next.length &&
    previous.charCodeAt(offset) === next.charCodeAt(offset)
  ) {
    offset++
  }

  const last = next.charCodeAt(offset - 1)

  return last >= 0xd8_00 && last <= 0xdb_ff ? offset - 1 : offset
}

const measure = (prefixLength: number) => {
  const prefix = 'a'.repeat(prefixLength)
  const original = `${prefix}🌱 second`
  const extended = `${prefix}🌳 first 🌱 second`
  const calls = prefixLength < 1024 ? 8192 : 128

  const compare = (previous: string, next: string, expected: number) => {
    const scans = { linear: linearOffset, current: replacementOffset }
    const samples: Record<keyof typeof scans, Array<number>> = { linear: [], current: [] }
    const order = ['linear', 'current'] as const

    for (let round = 0; round < 14; round++) {
      for (const side of round % 2 === 0 ? order : order.toReversed()) {
        const scan = scans[side]
        let total = 0
        const start = Bun.nanoseconds()

        for (let index = 0; index < calls; index++) {
          total += scan(previous, next)
        }

        const elapsed = Bun.nanoseconds() - start

        if (
          total !== expected * calls ||
          previous.slice(0, expected) + next.slice(expected) !== next
        ) {
          throw new Error(`Unexpected ${side} edit at ${expected}`)
        }

        if (round >= 2) {
          samples[side].push(elapsed / calls)
        }
      }
    }

    return {
      from: expected,
      linearNs: distribution(samples.linear),
      currentNs: distribution(samples.current),
    }
  }

  return {
    prefixLength,
    calls,
    append: compare(original, `${original}.`, original.length),
    replaceEmoji: compare(original, extended, prefixLength),
    retract: compare(extended, prefix.slice(0, 100), 100),
  }
}

for (const length of [513, 65_537]) {
  Effect.runSync(Console.log(JSON.stringify(measure(length))))
}
