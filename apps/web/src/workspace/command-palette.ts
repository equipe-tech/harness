import { ThreadId } from '@harness/contracts/ids'
import { ThreadLocation } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import type { IconName } from '#components/Icon'

import type { Excerpt } from './components/MessageExcerpt.ts'
import type { FoldedText } from './palette-ranking.ts'

export const CommandPalette = Schema.Struct({
  query: Schema.String,
  active: Schema.NullOr(Schema.String),
  reveal: Schema.Natural,
  activity: Schema.Record(Schema.String, Schema.Number),
  opening: Schema.Natural,
  location: Schema.NullOr(Schema.Struct({ id: ThreadId, place: ThreadLocation })),
})

export type CommandPalette = typeof CommandPalette.Type

const ShownEntry = Schema.Struct({
  query: Schema.String,
  key: Schema.NullOr(Schema.String),
})

export const paletteMessages = {
  ToggledPalette: {},
  EditedPaletteQuery: { query: Schema.String },
  SteppedPaletteEntry: { step: Schema.Literals([1, -1]) },
  PointedPaletteEntry: { key: Schema.String },
  EnteredPalette: { shown: ShownEntry },
  PickedPaletteEntry: { key: Schema.String },
  EscapedPalette: {},
  ClosedPalette: {},
}

export type PaletteKey = 'Command' | 'Control' | 'B' | 'N' | '`'

export type PaletteEntry<M> = {
  readonly key: string
  readonly title: string
  readonly text: FoldedText
  readonly message: M
  readonly icon?: IconName
  readonly hint?: string
  readonly shortcut?: ReadonlyArray<PaletteKey>
  readonly danger?: boolean
  readonly reveals?: 'Sidebar' | 'Thread'
  readonly thread?: ThreadSummary
  readonly excerpt?: Excerpt
}

export type PaletteGroup<M> = {
  readonly name: 'Threads' | 'Projects' | 'Commands' | 'Settings' | 'Messages'
  readonly entries: ReadonlyArray<PaletteEntry<M>>
}

export const paletteEntries = <M>(groups: ReadonlyArray<PaletteGroup<M>>) =>
  groups.flatMap(({ entries }) => entries)

export const highlightedEntry = <M>(
  entries: ReadonlyArray<PaletteEntry<M>>,
  active: CommandPalette['active'],
) => entries.find(({ key }) => key === active) ?? entries[0]

export const enteredEntry = <M>(
  entries: ReadonlyArray<PaletteEntry<M>>,
  { query, active }: Pick<CommandPalette, 'query' | 'active'>,
  shown: typeof ShownEntry.Type,
) => {
  const picked = entries.find(({ key }) => key === active)
  const offered = shown.query === query ? entries.find(({ key }) => key === shown.key) : entries[0]

  return picked ?? offered
}
