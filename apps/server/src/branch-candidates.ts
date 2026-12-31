import { Data, Effect } from 'effect'

import { suggestedBranchLimit } from './workspace-name-generation.ts'

class BranchNameConflict extends Data.TaggedError('BranchNameConflict') {}

export type BranchChoice = {
  readonly name?: string
  readonly automaticName: string
  readonly branches: ReadonlyArray<string>
}

export const branchCandidates = ({
  name,
  automaticName,
  branches,
}: BranchChoice): Effect.Effect<
  Iterable<{ readonly branch: string; readonly suffix: string }>,
  BranchNameConflict
> => {
  const requested = name ?? automaticName

  const refTaken = (branch: string) =>
    branches.some((ref) => ref === branch || ref.startsWith(`${branch}/`))

  if (
    branches.some((ref) => requested.startsWith(`${ref}/`)) ||
    (name !== undefined && refTaken(name))
  ) {
    return Effect.fail(new BranchNameConflict())
  }

  const free = Array.from({ length: 50 }, (_, index) => {
    const suffix = index === 0 ? '' : `-${index + 1}`

    const base = suffix
      ? automaticName.slice(0, suggestedBranchLimit - suffix.length).replace(/-$/u, '')
      : automaticName

    return { branch: name ?? `${base}${suffix}`, suffix }
  }).filter(({ branch }) => !refTaken(branch))

  return free.length === 0 ? Effect.fail(new BranchNameConflict()) : Effect.succeed(free)
}
