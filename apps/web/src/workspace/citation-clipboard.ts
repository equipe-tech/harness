import { Option, Schema } from 'effect'

import type { ChipText } from './chip-text.ts'
import { isCitation } from './citation-chips.ts'
import type { CitationTarget } from './citation-chips.ts'
import { ChipTarget } from './message-draft.ts'
import type { MessageDraft } from './message-draft.ts'
import { copiedChips } from './reference-text.ts'

const citationTransfer = 'application/x-harness-citations'

const CopiedCitations = Schema.fromJsonString(
  Schema.Struct({
    text: Schema.String,
    mentions: Schema.NonEmptyArray(
      Schema.Struct({
        start: Schema.Natural,
        end: Schema.Natural,
        target: Schema.Union([
          ChipTarget.cases.Citation,
          ChipTarget.cases.FileCitation,
          ChipTarget.cases.TerminalCitation,
        ]),
      }),
    ),
  }),
)

const encodeCitations = Schema.encodeUnknownOption(CopiedCitations)
const decodeCitations = Schema.decodeUnknownOption(CopiedCitations)

export const copyCitations = ({ text, mentions }: MessageDraft, clipboard: DataTransfer | null) => {
  const copied = copiedChips(text, mentions, 'Chips')

  const citations = copied.mentions.flatMap(({ start, end, target }) =>
    target !== null && isCitation(target) ? [{ start, end, target }] : [],
  )

  const encoded = encodeCitations({ text: copied.text, mentions: citations })

  if (Option.isSome(encoded)) {
    clipboard?.setData(citationTransfer, encoded.value)
  }
}

export const pastedCitations = (
  clipboard: DataTransfer | null,
): ChipText<CitationTarget> | undefined =>
  Option.getOrUndefined(decodeCitations(clipboard?.getData(citationTransfer)))
