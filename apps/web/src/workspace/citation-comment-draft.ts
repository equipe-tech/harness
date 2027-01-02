import { citationCommentLimit } from '@harness/contracts/assistant-citation'

export const commentChanged = (draft: string, saved: string | undefined) =>
  draft.trim() !== (saved ?? '').trim()

export const leftComment = (
  draft: string,
  saved: string | undefined,
  limit = citationCommentLimit,
) => {
  if (!commentChanged(draft, saved)) {
    return 'Close'
  }

  return draft.length > limit ? 'KeepOpen' : 'Save'
}
