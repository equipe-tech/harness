import { Schema } from 'effect'

import { ThreadId } from './ids.ts'
import { MemorySource } from './memory.ts'

const number = Schema.Int.check(Schema.isGreaterThan(0))
const phrase = Schema.NonEmptyString.check(Schema.isTrimmed(), Schema.isMaxLength(320))

export const DecisionText = Schema.Struct({
  choice: phrase,
  instead: Schema.NullOr(phrase),
  why: Schema.NullOr(phrase),
  appliesWhen: Schema.optionalKey(Schema.NullOr(phrase)),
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
  source: Schema.NullOr(MemorySource),
  at: Schema.Natural,
})

export type ProjectDecision = typeof ProjectDecision.Type

export const DecisionProposal = Schema.Struct({
  ...DecisionText.fields,
  id: Schema.NonEmptyString,
  operation: Schema.Literals(['Add', 'Replace', 'Retire']),
  target: Schema.NullOr(number),
  source: MemorySource,
  quote: Schema.NonEmptyString,
})

export type DecisionProposal = typeof DecisionProposal.Type

export const DecisionScope = Schema.Struct({
  project: Schema.NonEmptyString,
  thread: ThreadId,
})

export type DecisionScope = typeof DecisionScope.Type

export const DecisionNotice = Schema.Struct({
  number,
  replacement: Schema.NullOr(number),
})

export const ProjectDecisions = Schema.Struct({
  ...DecisionScope.fields,
  version: Schema.NonEmptyString,
  observer: DecisionObserver,
  permitted: Schema.Boolean,
  decisions: Schema.Array(ProjectDecision),
  notices: Schema.optionalKey(Schema.Array(DecisionNotice)),
  proposal: Schema.NullOr(DecisionProposal),
})

export type ProjectDecisions = typeof ProjectDecisions.Type

const proposal = Schema.NonEmptyString

const change = Schema.TaggedUnion({
  Accept: { id: proposal, text: DecisionText },
  Dismiss: { id: proposal },
  Acknowledge: { number },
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
