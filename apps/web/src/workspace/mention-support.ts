import type { SubmittedMention } from '@harness/contracts/mention'

const rejectedTarget = /\n\s*at \["mentions"\]\[(\d+)\]\["target"\]$/u

export const rejectsReference = (
  defect: unknown,
  mentions: ReadonlyArray<SubmittedMention> = [],
) => {
  const index = typeof defect === 'string' ? rejectedTarget.exec(defect)?.[1] : undefined
  const target = index === undefined ? undefined : mentions[Number(index)]?.target

  return target?._tag === 'Thread' || target?._tag === 'Group'
}
