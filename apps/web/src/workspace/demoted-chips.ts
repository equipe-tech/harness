import { writtenReferences } from '@harness/contracts/mention'

import { applyEdit } from './chip-text.ts'
import type { ChipText } from './chip-text.ts'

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

  return writtenReferences(kept.text, kept.mentions)
    .filter(({ start, end }) => dropped.some((chip) => chip.start < end && start < chip.end))
    .reduceRight<ChipText<T>>((current, { start }) => {
      const brackets = /\[*$/u.exec(current.text.slice(0, start))?.[0].length ?? 0

      return applyEdit(current, { start: start - brackets, end: start + 1 }).value
    }, kept)
}
