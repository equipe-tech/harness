import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'

import { applyEdit, editBetween, insertedChips } from './chip-text.ts'
import type { ChipLabel, ChipText } from './chip-text.ts'

export const TriggerCharacter = Schema.Literals(['/', '@', '$'])

export type TriggerCharacter = typeof TriggerCharacter.Type

export const Caret = Schema.NullOr(Schema.Struct({ start: Schema.Int, end: Schema.Int }))

export type Caret = typeof Caret.Type

export const Trigger = UiSchema.TaggedEnum({
  Closed: {},
  Open: {
    character: TriggerCharacter,
    start: Schema.Int,
    query: Schema.String,
    active: Schema.NullOr(Schema.String),
  },
  Dismissed: { start: Schema.Int },
})

export type Trigger = typeof Trigger.Type

export type OpenTrigger = typeof Trigger.cases.Open.Type

export const closedTrigger: Trigger = Trigger.Closed()

const isTriggerCharacter = Schema.is(TriggerCharacter)

const lastWord = new RegExp(`(?:^|\\s)([${TriggerCharacter.literals.join('')}])(\\S*)$`, 'u')

const amount = /^\.?\d[\d_]*(?:[.,][\d_]+)*(?:[kmbt]|e\d+)?[.,;:!?)"'”’]*$/iu

const wordRest = /^\S*/u

const tokenEnd = <T>(value: ChipText<T>, from: number) => {
  const limit = value.mentions.reduce(
    (end, chip) => (chip.start >= from ? Math.min(end, chip.start) : end),
    value.text.length,
  )

  return from + (wordRest.exec(value.text.slice(from, limit))?.[0].length ?? 0)
}

export const foundTrigger = <T>(value: ChipText<T>, caret: Caret) => {
  if (caret === null || caret.start !== caret.end) {
    return undefined
  }

  const match = lastWord.exec(value.text.slice(0, caret.end))
  const character = match?.[1]
  const query = match?.[2] ?? ''
  const start = caret.end - query.length - 1

  return isTriggerCharacter(character) &&
    !(character === '$' && amount.test(value.text.slice(start + 1, tokenEnd(value, caret.end)))) &&
    !value.mentions.some((chip) => chip.end >= start && chip.start < caret.end)
    ? { character, start, query }
    : undefined
}

const typedAt = <T>(
  value: ChipText<T>,
  trigger: Pick<OpenTrigger, 'character' | 'start' | 'query'>,
) => {
  const typed = trigger.character + trigger.query
  const end = trigger.start + typed.length

  return (
    value.text.startsWith(typed, trigger.start) &&
    (trigger.start === 0 || /\s/u.test(value.text.charAt(trigger.start - 1))) &&
    !value.mentions.some((chip) => chip.end > trigger.start && chip.start < end)
  )
}

const spacedName = /^[^\s./]+[^\S\n\r\u2028\u2029][^\n\r\u2028\u2029]*$/u

export const isSpaced = (query: string) => /\s/u.test(query)

const continuedTrigger = <T>(
  previous: Trigger,
  value: ChipText<T>,
  caret: Caret,
  named: (query: string) => boolean,
) => {
  if (
    previous._tag !== 'Open' ||
    previous.character !== '@' ||
    caret === null ||
    caret.start !== caret.end
  ) {
    return undefined
  }

  const { character, start } = previous
  const found = { character, start, query: value.text.slice(start + 1, caret.end) }

  return spacedName.test(found.query) && typedAt(value, found) && named(found.query)
    ? found
    : undefined
}

const keepsRow = (previous: Trigger, found: NonNullable<ReturnType<typeof foundTrigger>>) =>
  previous._tag === 'Open' &&
  previous.start === found.start &&
  previous.character === found.character &&
  previous.query === found.query

export const nextTrigger = <T>(
  previous: Trigger,
  value: ChipText<T>,
  caret: Caret,
  named: (query: string) => boolean = () => false,
): Trigger => {
  const found = foundTrigger(value, caret) ?? continuedTrigger(previous, value, caret, named)

  if (found === undefined) {
    return previous._tag === 'Closed' ? previous : closedTrigger
  }

  if (previous._tag === 'Dismissed' && previous.start === found.start) {
    return previous
  }

  return keepsRow(previous, found) ? previous : Trigger.Open({ ...found, active: null })
}

export const movedTrigger = <T>(trigger: Trigger, before: ChipText<T>, after: ChipText<T>) => {
  if (trigger._tag === 'Closed' || before === after) {
    return trigger
  }

  const { range, insert } = editBetween(before, after)
  const typedEnd = trigger.start + (trigger._tag === 'Open' ? 1 + trigger.query.length : 1)

  if (typedEnd <= range.start) {
    return trigger
  }

  return trigger.start >= range.end
    ? { ...trigger, start: trigger.start + insert.text.length - (range.end - range.start) }
    : closedTrigger
}

export const highlightedRow = (trigger: Trigger, row: string | null): Trigger =>
  trigger._tag === 'Open' ? { ...trigger, active: row } : trigger

export const dismissedTrigger = (trigger: Trigger): Trigger =>
  trigger._tag === 'Open' ? Trigger.Dismissed({ start: trigger.start }) : trigger

export const withoutTriggerText = <T>(value: ChipText<T>, trigger: OpenTrigger) =>
  typedAt(value, trigger)
    ? applyEdit(value, {
        start: trigger.start,
        end: tokenEnd(value, trigger.start + 1 + trigger.query.length),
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
    end: tokenEnd(value, trigger.start + 1 + trigger.query.length),
  }

  const placed = insertedChips(value, range, [chip]).value

  return placed.mentions.some(({ target }) => target === chip.target) ? placed : value
}
