import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

export const InlineRename = Schema.Struct({
  target: Schema.String,
  name: Schema.String,
  draft: Schema.String,
  saving: Schema.Boolean,
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

export type InlineRename = typeof InlineRename.Type

export const startedRename = (target: string, name: string): InlineRename => ({
  target,
  name,
  draft: name,
  saving: false,
  error: null,
})

export const renamedTo = ({ draft, name }: InlineRename) => {
  const next = draft.trim()

  return next === '' || next === name ? null : next
}

export const editedRename = (rename: InlineRename | null, draft: string) =>
  rename === null || rename.saving ? rename : { ...rename, draft, error: null }

export const failedRename = (
  rename: InlineRename | null,
  target: string,
  reason: WorkspaceError['reason'],
) => (rename?.target === target ? { ...rename, saving: false, error: reason } : rename)

export const settledRename = (rename: InlineRename | null, target: string) =>
  rename?.target === target ? null : rename
