import { ThreadId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'
import { Command, Component } from 'effect/ui'

import { citeSourceInField } from './citation-field.ts'
import { requestFocus } from './composer-field.ts'
import { ChipTarget } from './message-draft.ts'

const citingField = (thread: ThreadId) =>
  [...document.querySelectorAll<HTMLElement>('.timeline')]
    .filter(({ dataset }) => dataset['thread'] === thread)
    .flatMap((timeline) => [
      ...(timeline.parentElement?.querySelectorAll<HTMLElement>(
        ':scope > .composer-area message-field[data-cites]',
      ) ?? []),
    ])
    .at(0)

export const acceptsSources = (thread: ThreadId) => citingField(thread) !== undefined

export const CiteSource = Command.make(
  'CiteSource',
  {
    args: {
      thread: ThreadId,
      target: Schema.Union([ChipTarget.cases.FileCitation, ChipTarget.cases.TerminalCitation]),
      focused: Schema.Boolean,
    },
  },
  ({ thread, target, focused }) =>
    Effect.sync(() => {
      const field = citingField(thread)

      return field !== undefined && citeSourceInField(field, target, focused)
    }),
)

export const FocusCitingComposer = Command.make(
  'FocusCitingComposer',
  { args: { thread: ThreadId } },
  ({ thread }) =>
    Effect.sync(() => {
      const field = citingField(thread)

      if (field !== undefined) {
        requestFocus(field)
      }

      return Component.noop
    }),
)
