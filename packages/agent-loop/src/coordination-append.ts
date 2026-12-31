import type { InputId, ThreadId } from '@harness/contracts/ids'

export type CoordinationGuard = {
  readonly coordination: {
    readonly source: ThreadId
    readonly request?: true
    readonly outcomes?: ReadonlyArray<InputId>
    readonly target?: ThreadId | ReadonlyArray<ThreadId> | undefined
  }
}

export const coordinationAccessSql = `
  SELECT 1 FROM threads sender WHERE sender.id = ? AND sender.coordinator IS NULL AND sender.archived_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM workspace_settings WHERE name = 'coordination' AND value = 'false'
    )
    AND NOT EXISTS (
      SELECT 1 FROM projects
      WHERE path = COALESCE(sender.project, sender.cwd) AND removed_at IS NOT NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM json_each(?) target WHERE NOT EXISTS (
        SELECT 1 FROM threads recipient WHERE recipient.id = target.value
          AND recipient.id <> sender.id
          AND recipient.coordinator IS NULL AND recipient.archived_at IS NULL
          AND COALESCE(recipient.project, recipient.cwd) = COALESCE(sender.project, sender.cwd)
          AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = recipient.id)
      )
    )
`

export const coordinationBindings = ({ coordination: { source, target } }: CoordinationGuard) =>
  [source, JSON.stringify([target ?? []].flat())] as const

export const coordinationCondition = (guard: CoordinationGuard) => {
  const { request, outcomes } = guard.coordination
  const bounds = coordinationBindings(guard)
  const appointment = request ? "AND sender.captain IS NOT 'Former'" : ''

  const awaited = outcomes
    ? `AND NOT EXISTS (
    SELECT 1 FROM json_each(?) outcome WHERE NOT EXISTS (
      SELECT 1 FROM request_waits WHERE thread_id = sender.id AND request = outcome.value
    )
  )`
    : ''

  return {
    query: `${coordinationAccessSql} ${appointment} ${awaited}`,
    parameters: outcomes ? [...bounds, JSON.stringify(outcomes)] : bounds,
  }
}
