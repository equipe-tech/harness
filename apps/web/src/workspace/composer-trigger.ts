import { Schema } from 'effect'
import { UiSchema } from 'effect/ui'

import { applyEdit, insertedChips } from './chip-text.ts'
import type { ChipLabel, ChipText } from './chip-text.ts'

export const TriggerCharacter = Schema.Literals(['/', '@'])

export type TriggerCharacter = typeof TriggerCharacter.Type

export const Caret = Schema.NullOr(Schema.Struct({ start: Schema.Int, end: Schema.Int }))

export type Caret = typeof Caret.Type

export const Trigger = UiSchema.TaggedEnum({
  Closed: {},
  Open: {
    character: TriggerCharacter,
    start: Schema.Int,
    query: Schema.String,
    active: Schema.Int,
  },
  Dismissed: { start: Schema.Int },
})

export type Trigger = typeof Trigger.Type

type OpenTrigger = Extract<Trigger, { readonly _tag: 'Open' }>

export const closedTrigger: Trigger = Trigger.Closed()

const isTriggerCharacter = Schema.is(TriggerCharacter)

const lastWord = new RegExp(`(?:^|\\s)([${TriggerCharacter.literals.join('')}])(\\S*)$`, 'u')

export const foundTrigger = <T>(value: ChipText<T>, caret: Caret) => {
  if (caret === null || caret.start !== caret.end) {
    return undefined
  }

  const match = lastWord.exec(value.text.slice(0, caret.end))
  const character = match?.[1]
  const query = match?.[2] ?? ''
  const start = caret.end - query.length - 1

  return isTriggerCharacter(character) &&
    !value.mentions.some((chip) => chip.end >= start && chip.start < caret.end)
    ? { character, start, query }
    : undefined
}

const keepsRow = (previous: Trigger, found: NonNullable<ReturnType<typeof foundTrigger>>) =>
  previous._tag === 'Open' &&
  previous.start === found.start &&
  previous.character === found.character &&
  previous.query === found.query

export const nextTrigger = <T>(previous: Trigger, value: ChipText<T>, caret: Caret): Trigger => {
  const found = foundTrigger(value, caret)

  if (found === undefined) {
    return previous._tag === 'Closed' ? previous : closedTrigger
  }

  if (previous._tag === 'Dismissed' && previous.start === found.start) {
    return previous
  }

  return keepsRow(previous, found) ? previous : Trigger.Open({ ...found, active: 0 })
}

export const highlightedRow = (trigger: Trigger, row: number): Trigger =>
  trigger._tag === 'Open' ? { ...trigger, active: row } : trigger

export const dismissedTrigger = (trigger: Trigger): Trigger =>
  trigger._tag === 'Open' ? Trigger.Dismissed({ start: trigger.start }) : trigger

const triggerRange = (trigger: OpenTrigger) => ({
  start: trigger.start,
  end: trigger.start + 1 + trigger.query.length,
})

export const withoutTriggerText = <T>(value: ChipText<T>, trigger: OpenTrigger) =>
  applyEdit(value, triggerRange(trigger)).value

export const withTriggerChip = <T>(
  value: ChipText<T>,
  trigger: OpenTrigger,
  chip: ChipLabel<T>,
) => {
  const placed = insertedChips(value, triggerRange(trigger), [chip]).value

  return placed.mentions.some(({ target }) => target === chip.target) ? placed : value
}
