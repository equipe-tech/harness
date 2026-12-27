import { arms } from './thread-event-schema.ts'
import type { Arm } from './thread-event-schema.ts'

export type Run = { readonly block: number; readonly position: number; readonly arm: Arm }

export const balancedBlocks = (): ReadonlyArray<Run> =>
  arms.flatMap((_, block) =>
    arms.flatMap((__, position) => {
      const step = position % 2 === 1 ? (position + 1) / 2 : arms.length - position / 2
      const arm = arms[(block + step) % arms.length]

      return arm === undefined ? [] : [{ block: block + 1, position: position + 1, arm }]
    }),
  )
