import type { InputId } from '@harness/contracts/ids'
import type { SubmitThreadInput } from '@harness/contracts/workspace-rpc'

import { unchangedDraft } from './draft-submission.ts'
import { startedSide } from './side-start.ts'
import { blankDraft } from './thread-draft.ts'
import type { ThreadDraft } from './thread-draft.ts'

const movedEdit = (edit: ThreadDraft['edit'], inputId: InputId) =>
  edit && { ...edit, replaces: { inputId, latest: inputId } }

export const draftAfterSend = (
  draft: ThreadDraft,
  input: SubmitThreadInput,
  awaitingEcho: ThreadDraft['awaitingEcho'],
): ThreadDraft => {
  const side = startedSide(draft.side)

  return unchangedDraft(draft, input)
    ? {
        ...blankDraft,
        side,
        continuedStop: draft.continuedStop,
        awaitingEcho,
        ...draft.edit?.aside,
      }
    : {
        ...draft,
        edit: movedEdit(draft.edit, input.inputId),
        side,
        submission: null,
        outbox: null,
        sending: false,
        error: null,
        awaitingEcho,
      }
}
