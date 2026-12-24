import type { ThreadId } from '@harness/contracts/ids'

export type CoordinationGuard = {
  readonly coordination: {
    readonly source: ThreadId
    readonly target?: ThreadId | undefined
    readonly results?: boolean | undefined
  }
}

export const coordinationAccessSql = `
  SELECT 1 FROM threads sender
  JOIN coordination_settings policy ON policy.project = COALESCE(sender.project, sender.cwd)
  LEFT JOIN threads recipient ON recipient.id = ?
  WHERE sender.id = ? AND sender.coordinator IS NULL AND sender.archived_at IS NULL
    AND policy.enabled = 1 AND policy.results >= ?
    AND NOT EXISTS (SELECT 1 FROM projects WHERE path = policy.project AND removed_at IS NOT NULL)
    AND (? IS NULL OR (
      recipient.id <> sender.id AND recipient.coordinator IS NULL AND recipient.archived_at IS NULL
      AND COALESCE(recipient.project, recipient.cwd) = policy.project
      AND (EXISTS (
        SELECT 1 FROM coordination_recipients
        WHERE project = policy.project AND target = recipient.id
      ) OR EXISTS (
        SELECT 1 FROM coordination_starts WHERE project = policy.project AND target = recipient.id
          AND started_by = sender.id AND granted = 1
      ))
    ))
`

export const coordinationBindings = ({
  coordination: { source, target, results },
}: CoordinationGuard) => [target ?? null, source, results ? 1 : 0, target ?? null] as const
