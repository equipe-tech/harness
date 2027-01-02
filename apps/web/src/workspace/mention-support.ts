import type { SubmittedMention } from '@harness/contracts/mention'

const referenceTargets: ReadonlySet<string | undefined> = new Set([
  'Thread',
  'Group',
  'PullRequest',
])

const rejectedTarget = /\n\s*at \["mentions"\]\[(\d+)\]\["target"\]$/u

export const rejectsReference = (
  defect: unknown,
  mentions: ReadonlyArray<SubmittedMention> = [],
) => {
  const index = typeof defect === 'string' ? rejectedTarget.exec(defect)?.[1] : undefined
  const target = index === undefined ? undefined : mentions[Number(index)]?.target

  return referenceTargets.has(target?._tag)
}
