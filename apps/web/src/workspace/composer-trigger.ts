import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'

import { applyEdit, editBetween, insertedChips } from './chip-text.ts'
import type { ChipLabel, ChipText } from './chip-text.ts'
import { opensPullRequest, pullRequestTrigger, pullRequestWordEnd } from './pull-request-trigger.ts'

export const TriggerCharacter = Schema.Literals(['/', '@', '$', '#'])

export type TriggerCharacter = typeof TriggerCharacter.Type

export const Caret = Schema.NullOr(Schema.Struct({ start: Schema.Int, end: Schema.Int }))

export type Caret = typeof Caret.Type

export const Trigger = UiSchema.TaggedEnum({
  Closed: {},
  Open: {
    character: TriggerCharacter,
    start: Schema.Int,
    query: Schema.String,
    suffix: Schema.optionalKey(Schema.String),
    active: Schema.NullOr(Schema.String),
  },
  Dismissed: { start: Schema.Int, length: Schema.optionalKey(Schema.Int) },
  Selecting: { start: Schema.Int, length: Schema.Int },
})

export type Trigger = typeof Trigger.Type

export type OpenTrigger = typeof Trigger.cases.Open.Type

export const closedTrigger: Trigger = Trigger.Closed()

const isTriggerCharacter = Schema.is(TriggerCharacter)

const lastWord = /(?:^|\s)([/@$])(\S*)$/u

const mentionBoundary = new RegExp(`[^\\S ]| [${TriggerCharacter.literals.join('')}]`, 'u')

const amount = /^\.?\d[\d_]*(?:[.,][\d_]+)*(?:[kmbt]|e\d+)?[.,;:!?)"'”’]*$/iu

const wordRest = /^\S*/u

const tokenEnd = <T>(value: ChipText<T>, from: number) => {
  const limit = value.mentions.reduce(
    (end, chip) => (chip.start >= from ? Math.min(end, chip.start) : end),
    value.text.length,
  )

  return from + (wordRest.exec(value.text.slice(from, limit))?.[0].length ?? 0)
}

const typedTrigger = (before: string) => {
  const match = lastWord.exec(before)
  const character = match?.[1]
  const query = match?.[2] ?? ''

  return isTriggerCharacter(character)
    ? { character, start: before.length - query.length - 1, query }
    : pullRequestTrigger(before)
}

export const foundTrigger = <T>(value: ChipText<T>, caret: Caret) => {
  if (caret === null || caret.start !== caret.end) {
    return undefined
  }

  const typed = typedTrigger(value.text.slice(0, caret.end))

  if (typed === undefined) {
    return undefined
  }

  const { character, start, query } = typed

  return !(
    character === '$' && amount.test(value.text.slice(start + 1, tokenEnd(value, caret.end)))
  ) && !value.mentions.some((chip) => chip.end >= start && chip.start < caret.end)
    ? { character, start, query }
    : undefined
}

type FoundTrigger = Pick<OpenTrigger, 'start' | 'character' | 'query' | 'suffix'>

const typedText = (trigger: FoundTrigger) =>
  trigger.character + trigger.query + (trigger.suffix ?? '')

const startsAt = (text: string, { character, start }: FoundTrigger) =>
  character === '#'
    ? opensPullRequest(text, start)
    : start === 0 || /\s/u.test(text.charAt(start - 1))

const typedAt = <T>(value: ChipText<T>, trigger: FoundTrigger) => {
  const typed = typedText(trigger)
  const end = trigger.start + typed.length

  return (
    value.text.startsWith(typed, trigger.start) &&
    startsAt(value.text, trigger) &&
    !value.mentions.some((chip) => chip.end >= trigger.start && chip.start < end)
  )
}

const triggerEnd = <T>(value: ChipText<T>, trigger: OpenTrigger) => {
  const end = trigger.start + typedText(trigger).length

  if (trigger.character === '#') {
    return Math.min(pullRequestWordEnd(value.text, end), tokenEnd(value, end))
  }

  return trigger.character === '@' ? end : tokenEnd(value, end)
}

type Change<T> = ChipText<T> | 'Move'

type LocatedTrigger = Exclude<Trigger, { readonly _tag: 'Closed' }>

const mentionLength = (trigger: LocatedTrigger) => {
  if (trigger._tag !== 'Open') {
    return trigger.length
  }

  return trigger.character === '@' ? typedText(trigger).length : undefined
}

const mentionEnd = <T>(previous: LocatedTrigger, value: ChipText<T>, change: Change<T>) => {
  const length = mentionLength(previous)

  if (length === undefined) {
    return undefined
  }

  const end = previous.start + length

  if (change === 'Move') {
    return end
  }

  const before = change.text.slice(0, previous.start + 1)
  const after = change.text.slice(end)

  return value.text.startsWith(before) && value.text.endsWith(after)
    ? value.text.length - after.length
    : undefined
}

const mentionAt = (text: string, start: number, caret: number, end: number): FoundTrigger => {
  const query = text.slice(start + 1, caret)
  const suffix = text.slice(caret, end)

  return { character: '@', start, query, ...(suffix && { suffix }) }
}

const keepsRow = (previous: Trigger, found: FoundTrigger) =>
  previous._tag === 'Open' &&
  previous.start === found.start &&
  previous.character === found.character &&
  previous.query === found.query &&
  previous.suffix === found.suffix

const opened = (previous: Trigger, found: FoundTrigger) =>
  keepsRow(previous, found) ? previous : Trigger.Open({ ...found, active: null })

const continuedMention = <T>(
  previous: LocatedTrigger,
  value: ChipText<T>,
  caret: NonNullable<Caret>,
  change: Change<T>,
) => {
  const { start } = previous
  const end = mentionEnd(previous, value, change)

  if (end === undefined || caret.start <= start || caret.end > end) {
    return undefined
  }

  const found = mentionAt(value.text, start, caret.end, end)

  if (mentionBoundary.test(typedText(found)) || !typedAt(value, found)) {
    return undefined
  }

  const length = end - start

  if (previous._tag === 'Dismissed') {
    return Trigger.Dismissed({ start, length })
  }

  return caret.start === caret.end ? opened(previous, found) : Trigger.Selecting({ start, length })
}

const freshTrigger = <T>(
  previous: Trigger,
  value: ChipText<T>,
  caret: NonNullable<Caret>,
  change: Change<T>,
): Trigger => {
  const found = foundTrigger(value, caret)

  if (found === undefined) {
    return closedTrigger
  }

  if (previous._tag !== 'Closed' && previous.start === found.start) {
    if (found.character === '@' && mentionLength(previous) !== undefined) {
      return closedTrigger
    }

    if (previous._tag === 'Dismissed' && previous.length === undefined) {
      return previous
    }
  }

  return opened(
    previous,
    found.character === '@' && change === 'Move'
      ? mentionAt(value.text, found.start, caret.end, tokenEnd(value, caret.end))
      : found,
  )
}

export const nextTrigger = <T>(
  previous: Trigger,
  value: ChipText<T>,
  caret: Caret,
  change: Change<T> = 'Move',
): Trigger => {
  if (caret === null) {
    return closedTrigger
  }

  const continued =
    previous._tag === 'Closed' ? undefined : continuedMention(previous, value, caret, change)

  return continued ?? freshTrigger(previous, value, caret, change)
}

export const movedTrigger = <T>(trigger: Trigger, before: ChipText<T>, after: ChipText<T>) => {
  if (trigger._tag === 'Closed' || before === after) {
    return trigger
  }

  const { range, insert } = editBetween(before, after)

  const typedEnd =
    trigger.start + (trigger._tag === 'Open' ? typedText(trigger).length : (trigger.length ?? 1))

  if (typedEnd <= range.start) {
    return trigger
  }

  return trigger.start >= range.end
    ? { ...trigger, start: trigger.start + insert.text.length - (range.end - range.start) }
    : closedTrigger
}

export const highlightedRow = (trigger: Trigger, row: string | null): Trigger =>
  trigger._tag === 'Open' ? { ...trigger, active: row } : trigger

export const dismissedTrigger = (trigger: Trigger): Trigger => {
  if (trigger._tag !== 'Open') {
    return trigger
  }

  const length = mentionLength(trigger)

  return Trigger.Dismissed({ start: trigger.start, ...(length !== undefined && { length }) })
}

export const withoutTriggerText = <T>(value: ChipText<T>, trigger: OpenTrigger) =>
  typedAt(value, trigger)
    ? applyEdit(value, {
        start: trigger.start,
        end: triggerEnd(value, trigger),
      }).value
    : undefined

export const withTriggerChip = <T>(
  value: ChipText<T>,
  trigger: OpenTrigger,
  chip: ChipLabel<T>,
) => {
  if (!typedAt(value, trigger)) {
    return value
  }

  const range = {
    start: trigger.start,
    end: triggerEnd(value, trigger),
  }

  const placed = insertedChips(value, range, [chip], false).value

  return placed.mentions.some(({ target }) => target === chip.target) ? placed : value
}
