import type { SubmittedMention } from '@harness/contracts/mention'

const rejectedTarget = /\n\s*at \["mentions"\]\[(\d+)\]\["target"\]$/u

const newTargets = new Set<SubmittedMention['target']['_tag']>([
  'Thread',
  'Group',
  'Citation',
  'FileCitation',
  'TerminalCitation',
])

export const rejectsReference = (
  defect: unknown,
  mentions: ReadonlyArray<SubmittedMention> = [],
) => {
  const index = typeof defect === 'string' ? rejectedTarget.exec(defect)?.[1] : undefined
  const target = index === undefined ? undefined : mentions[Number(index)]?.target

  return target !== undefined && newTargets.has(target._tag)
}
