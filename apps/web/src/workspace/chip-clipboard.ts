import { Option, Schema } from 'effect'

import type { Chip, ChipText } from './chip-text.ts'
import { ChipTarget } from './message-draft.ts'

const CopiedChip = Schema.Struct({
  start: Schema.Natural,
  end: Schema.Natural,
  target: ChipTarget.cases.PullRequest,
})

export type CopiedChip = typeof CopiedChip.Type

const CopiedChips = Schema.fromJsonString(
  Schema.Struct({ text: Schema.String, mentions: Schema.Array(CopiedChip) }),
)

const encodeChips = Schema.encodeSync(CopiedChips)

const decodeChips = Schema.decodeUnknownOption(CopiedChips)

export const chipTransfer = 'application/x-harness-chips'

const isCopiedChip = (chip: Chip<ChipTarget | null>): chip is CopiedChip =>
  chip.target?._tag === 'PullRequest'

export const encodedChips = ({ text, mentions }: ChipText<ChipTarget | null>) => {
  const chips = mentions.filter(isCopiedChip)

  return chips.length === 0 ? undefined : encodeChips({ text, mentions: chips })
}

export const decodedChips = (encoded: string, text: string): ReadonlyArray<CopiedChip> =>
  decodeChips(encoded).pipe(
    Option.filter((copied) => copied.text === text),
    Option.match({ onNone: () => [], onSome: ({ mentions }) => mentions }),
  )
