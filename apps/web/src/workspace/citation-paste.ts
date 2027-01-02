import { citationCountLimit } from '@harness/contracts/assistant-citation'
import { mentionsFit } from '@harness/contracts/mention'

import { applyEdit } from './chip-text.ts'
import type { Chip, ChipText, Edited, TextRange } from './chip-text.ts'
import { citationCount } from './citation-chips.ts'
import type { CitationTarget } from './citation-chips.ts'
import type { MentionScope } from './mention-catalog.ts'
import type { ChipTarget, MessageDraft } from './message-draft.ts'
import { pastedMessage } from './reference-text.ts'

const citedPaste = (
  { text, mentions }: ChipText<CitationTarget>,
  scope: MentionScope | undefined,
  { before, after }: { readonly before: string; readonly after: string },
): MessageDraft => {
  const placed: Array<Chip<ChipTarget>> = []
  let pasted = ''
  let offset = 0

  const append = (part: MessageDraft) => {
    placed.push(
      ...part.mentions.map((chip) => ({
        ...chip,
        start: chip.start + pasted.length,
        end: chip.end + pasted.length,
      })),
    )

    pasted += part.text
  }

  for (const { start, end, target } of mentions) {
    const around = { before: before + text.slice(0, offset), after: text.slice(start) + after }

    append(pastedMessage(text.slice(offset, start), scope, around))

    append({ text: text.slice(start, end), mentions: [{ start: 0, end: end - start, target }] })

    offset = end
  }

  append(
    pastedMessage(text.slice(offset), scope, { before: before + text.slice(0, offset), after }),
  )

  return { text: pasted, mentions: placed }
}

export const pastedCitationEdit = (
  message: MessageDraft,
  at: TextRange,
  copied: ChipText<CitationTarget>,
  scope: MentionScope | undefined,
): Edited<ChipTarget> | undefined => {
  if (!mentionsFit(copied.text, copied.mentions, [])) {
    return undefined
  }

  const around = { before: message.text.slice(0, at.start), after: message.text.slice(at.end) }
  const edited = applyEdit(message, at, citedPaste(copied, scope, around))

  return edited.cut || citationCount(edited.value) > citationCountLimit ? undefined : edited
}
