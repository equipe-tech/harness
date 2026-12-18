import { join } from 'node:path'

import type { ThreadEvent } from '@harness/contracts/thread-event'

import { rootModule } from './model-context-implementation.ts'
import type { LineageStep } from './model-context-operation-coverage.ts'
import type { Point } from './model-context-points.ts'
import { addSample } from './model-context-timings.ts'
import type { Pair, Samples, Side } from './model-context-timings.ts'

type HistoryLineage = {
  readonly followHistory: (
    previous: ReadonlyArray<ThreadEvent> | undefined,
    next: ReadonlyArray<ThreadEvent>,
  ) => void
}

const lineagePath = 'packages/agent-loop/src/history-lineage.ts'

export const loadLineage = async (root: string): Promise<HistoryLineage | undefined> =>
  (await Bun.file(join(root, lineagePath)).exists())
    ? rootModule<HistoryLineage>(root, lineagePath, ['followHistory'])
    : undefined

const followers = (lineage: Pair<HistoryLineage | undefined>) => {
  const sides: ReadonlyArray<readonly [Side, HistoryLineage | undefined]> = [
    ['reference', lineage.reference],
    ['candidate', lineage.candidate],
  ]

  return sides.flatMap(([side, module]) =>
    module === undefined || (side === 'reference' && module === lineage.candidate)
      ? []
      : [[side, module] as const],
  )
}

const nextStep = (
  current: ReadonlyArray<ThreadEvent> | undefined,
  ordinal: number,
  reloadEvery: number,
): LineageStep => {
  if (current === undefined) {
    return 'load'
  }

  return reloadEvery > 0 && ordinal % reloadEvery === 0 ? 'reload' : 'extension'
}

export const makeHistoryWalk = (
  events: ReadonlyArray<ThreadEvent>,
  lineage: Pair<HistoryLineage | undefined>,
  reloadEvery: number,
) => {
  const following = followers(lineage)
  let current: ReadonlyArray<ThreadEvent> | undefined

  return (point: Point, ordinal: number, samples: Samples) => {
    if (current !== undefined && point.length < current.length) {
      throw new Error(`Points must increase, but ${point.length} follows ${current.length}`)
    }

    const step = nextStep(current, ordinal, reloadEvery)
    const previous = step === 'extension' ? current : undefined

    const next = previous
      ? [...previous, ...events.slice(previous.length, point.length)]
      : events.slice(0, point.length).map((event) => structuredClone(event))

    for (const [side, { followHistory }] of following) {
      const started = performance.now()

      followHistory(previous, next)

      addSample(samples, 'followHistory', side, performance.now() - started)
    }

    current = next

    return { stored: next, step }
  }
}
