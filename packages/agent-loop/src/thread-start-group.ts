export const threadStartGroupSql = `
  CASE
    WHEN json_extract(s.request, '$.group') IS NULL THEN NULL
    WHEN EXISTS (SELECT 1 FROM threads WHERE id = s.id)
      THEN (SELECT thread_group FROM threads WHERE id = s.id)
    ELSE (
      SELECT member.thread_group FROM threads member
      WHERE json_valid(member.thread_group)
        AND json_extract(member.thread_group, '$.id') = json_extract(s.request, '$.group')
        AND COALESCE(member.project, member.cwd) = json_extract(s.request, '$.project')
        AND member.coordinator IS NULL AND member.archived_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM thread_starts other WHERE other.id = member.id)
      LIMIT 1
    )
  END
`
