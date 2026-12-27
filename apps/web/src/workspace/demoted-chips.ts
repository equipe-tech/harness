import { writtenReferences } from '@harness/contracts/mention'

import { applyEdit } from './chip-text.ts'
import type { ChipText, TextRange } from './chip-text.ts'

export const withInertReferences = <T>(
  message: ChipText<T>,
  exposed: (reference: TextRange) => boolean = () => true,
): ChipText<T> =>
  writtenReferences(message.text, message.mentions)
    .filter(exposed)
    .reduceRight<ChipText<T>>((current, { start }) => {
      const chip = current.mentions.findLast(({ end }) => end <= start)
      const plain = current.text.slice(chip?.end ?? 0, start)
      const brackets = /\[*$/u.exec(plain)?.[0].length ?? 0

      return applyEdit(current, { start: start - brackets, end: start + 1 }).value
    }, message)

export const withoutTargets = <T>(
  message: ChipText<T>,
  drop: (target: T) => boolean,
): ChipText<T> => {
  const dropped = message.mentions.filter(({ target }) => drop(target))

  if (dropped.length === 0) {
    return message
  }

  const kept: ChipText<T> = {
    ...message,
    mentions: message.mentions.filter(({ target }) => !drop(target)),
  }

  return withInertReferences(kept, ({ start, end }) =>
    dropped.some((chip) => chip.start < end && start < chip.end),
  )
}
