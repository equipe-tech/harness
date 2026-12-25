import type { ThreadId } from '@harness/contracts/ids'

export type CoordinationGuard = {
  readonly coordination: {
    readonly source: ThreadId
    readonly target?: ThreadId | undefined
  }
}

export const coordinationAccessSql = `
  SELECT 1 FROM threads sender LEFT JOIN threads recipient ON recipient.id = ?
  WHERE sender.id = ? AND sender.coordinator IS NULL AND sender.archived_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM workspace_settings WHERE name = 'coordination' AND value = 'false'
    )
    AND NOT EXISTS (
      SELECT 1 FROM projects
      WHERE path = COALESCE(sender.project, sender.cwd) AND removed_at IS NOT NULL
    )
    AND (? IS NULL OR (
      recipient.id <> sender.id AND recipient.coordinator IS NULL AND recipient.archived_at IS NULL
      AND COALESCE(recipient.project, recipient.cwd) = COALESCE(sender.project, sender.cwd)
      AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = recipient.id)
    ))
`

export const coordinationBindings = ({ coordination: { source, target } }: CoordinationGuard) =>
  [target ?? null, source, target ?? null] as const
