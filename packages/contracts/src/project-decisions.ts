import { Schema } from 'effect'

import { ThreadId } from './ids.ts'
import { MemorySource } from './memory.ts'

const number = Schema.Int.check(Schema.isGreaterThan(0))
const phrase = Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.isMaxLength(320))
const author = Schema.optionalKey(Schema.Literals(['Agent', 'User']))

export const DecisionText = Schema.Struct({
  choice: phrase,
  instead: Schema.NullOr(phrase),
  why: Schema.NullOr(phrase),
})

export type DecisionText = typeof DecisionText.Type

export const DecisionObserver = Schema.Struct({
  enabled: Schema.Boolean,
  model: Schema.NonEmptyString,
  thinking: Schema.NonEmptyString,
})

export type DecisionObserver = typeof DecisionObserver.Type

export const defaultObserver: DecisionObserver = {
  enabled: false,
  model: 'claude-sonnet-5-6',
  thinking: 'low',
}

export const ObserverSettings = Schema.Struct({
  version: Schema.NonEmptyString,
  observer: DecisionObserver,
})

export type ObserverSettings = typeof ObserverSettings.Type

export const ProjectDecision = Schema.Struct({
  ...DecisionText.fields,
  number,
  replaces: Schema.NullOr(number),
  retired: Schema.Boolean,
  author,
  source: Schema.NullOr(MemorySource),
  at: Schema.Natural,
})

export type ProjectDecision = typeof ProjectDecision.Type

export const DecisionProposal = Schema.Struct({
  ...DecisionText.fields,
  id: Schema.NonEmptyString,
  operation: Schema.Literals(['Add', 'Replace', 'Retire']),
  target: Schema.NullOr(number),
  author,
  source: MemorySource,
  quote: Schema.NullOr(Schema.NonEmptyString),
}).check(
  Schema.makeFilter(({ author, quote, operation, target }) =>
    author === 'Agent' ? quote === null && operation === 'Add' && target === null : quote !== null,
  ),
)

export type DecisionProposal = typeof DecisionProposal.Type

export const DecisionScope = Schema.Struct({
  project: Schema.NonEmptyString,
  thread: ThreadId,
})

export type DecisionScope = typeof DecisionScope.Type

export const ProjectDecisions = Schema.Struct({
  ...DecisionScope.fields,
  version: Schema.NonEmptyString,
  observer: DecisionObserver,
  permitted: Schema.Boolean,
  decisions: Schema.Array(ProjectDecision),
  proposal: Schema.NullOr(DecisionProposal),
})

export type ProjectDecisions = typeof ProjectDecisions.Type

const proposal = Schema.NonEmptyString

const change = Schema.TaggedUnion({
  Accept: { id: proposal, text: DecisionText },
  Dismiss: { id: proposal },
  Replace: { number, text: DecisionText },
  Retire: { number },
  Forget: { number },
})

export const DecisionUpdate = Schema.Struct({
  ...DecisionScope.fields,
  version: Schema.NonEmptyString,
  change,
})

export type DecisionUpdate = typeof DecisionUpdate.Type
