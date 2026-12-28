import { threadInputLength } from '@harness/contracts/workspace-rpc'

import { applyEdit } from './chip-text.ts'
import type { MessageDraft } from './message-draft.ts'
import { emptyMessage } from './message-draft.ts'

export const quotedPassage = (passage: string): MessageDraft | undefined => {
  const trimmed = passage.trim()
  const lines = trimmed.split(/\r?\n/u)
  const text = `${lines.map((line) => `> ${line}`.trimEnd()).join('\n')}\n\n`

  return trimmed === '' || text.length > threadInputLength
    ? undefined
    : applyEdit(emptyMessage, { start: 0, end: 0 }, { text, mentions: [] }).value
}
