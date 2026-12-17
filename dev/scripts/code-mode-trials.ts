import { resolve } from 'node:path'

import { Array as Arr, Number as Num, Record, Result, Schema } from 'effect'

import type { ThreadId } from '../../packages/contracts/src/ids.ts'
import { ThreadSettings } from '../../packages/contracts/src/thread-settings.ts'
import { readIsolatedTrial } from './code-mode-recording.ts'
import { TrialTask, trialTasks } from './code-mode-tasks.ts'

const Commit = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u))

const Trial = Schema.Struct({
  database: Schema.NonEmptyString,
  grade: Schema.Literals(['pass', 'fail']),
})

const Pair = Schema.Struct({ task: TrialTask, baseline: Trial, candidate: Trial })

const Plan = Schema.Struct({
  baseline: Commit,
  candidate: Commit,
  settings: ThreadSettings,
  pairs: Schema.NonEmptyArray(Pair),
})

const parse = Schema.decodeOption(Schema.fromJsonString(Plan), { onExcessProperty: 'error' })

type Recording = Result.Result.Success<ReturnType<typeof readIsolatedTrial>>

const score = ({ status, metrics }: Recording, grade: typeof Trial.Type.grade) => ({
  grade,
  status,
  passed:
    grade === 'pass' &&
    status === 'Ended' &&
    metrics.scripts > 0 &&
    metrics.completedNestedCalls > 0,
  metrics,
})

type ScoredPair = {
  readonly task: typeof TrialTask.Type
  readonly baseline: ReturnType<typeof score>
  readonly candidate: ReturnType<typeof score>
}

const meanDelta = (pairs: Arr.NonEmptyReadonlyArray<ScoredPair>) =>
  Record.map(pairs[0].baseline.metrics, (_, key) => {
    const deltas = pairs.map(
      ({ baseline, candidate }) => candidate.metrics[key] - baseline.metrics[key],
    )

    return Num.sumAll(deltas) / pairs.length
  })

const summarize = (pairs: Arr.NonEmptyReadonlyArray<ScoredPair>) => {
  const matched = pairs.filter(({ baseline, candidate }) => baseline.passed && candidate.passed)

  return {
    task: pairs[0].task,
    pairs: pairs.length,
    baselinePasses: Arr.countBy(pairs, ({ baseline }) => baseline.passed),
    candidatePasses: Arr.countBy(pairs, ({ candidate }) => candidate.passed),
    bothPassed: matched.length,
    meanDelta: Arr.isArrayNonEmpty(matched) ? meanDelta(matched) : null,
  }
}

type Comparison = Omit<typeof Plan.Type, 'pairs'> & {
  readonly scores: ReadonlyArray<ScoredPair>
  readonly summary: ReadonlyArray<ReturnType<typeof summarize>>
}

type Rejection =
  | { readonly reason: 'InvalidManifest' }
  | {
      readonly pair: number
      readonly side: 'baseline' | 'candidate'
      readonly reason: Result.Result.Failure<ReturnType<typeof readIsolatedTrial>> | 'ReusedThread'
    }

export const compareTrials = (manifest: string): Result.Result<Comparison, Rejection> =>
  Result.gen(function* () {
    const plan = parse(manifest)

    if (plan._tag === 'None') {
      return yield* Result.fail({ reason: 'InvalidManifest' as const })
    }

    const { baseline, candidate, settings, pairs } = plan.value
    const seen = new Set<ThreadId>()
    const scores: Array<ScoredPair> = []

    for (const [index, pair] of pairs.entries()) {
      const read = (side: 'baseline' | 'candidate') => {
        const { database, grade } = pair[side]
        const trial = readIsolatedTrial(resolve(database), trialTasks[pair.task].prompt, settings)
        const location = { pair: index + 1, side }

        if (Result.isFailure(trial)) {
          return Result.fail({ ...location, reason: trial.failure })
        }

        if (seen.has(trial.success.id)) {
          return Result.fail({ ...location, reason: 'ReusedThread' as const })
        }

        seen.add(trial.success.id)

        return Result.succeed(score(trial.success, grade))
      }

      scores.push({
        task: pair.task,
        baseline: yield* read('baseline'),
        candidate: yield* read('candidate'),
      })
    }

    return {
      baseline,
      candidate,
      settings,
      scores,
      summary: Object.values(Arr.groupBy(scores, ({ task }) => task)).map(summarize),
    }
  })

if (import.meta.main) {
  const result = compareTrials(await Bun.stdin.text())

  if (Result.isFailure(result)) {
    console.error(JSON.stringify(result.failure))

    process.exitCode = 2
  } else {
    console.log(JSON.stringify(result.success))

    if (
      result.success.scores.some(({ baseline, candidate }) => !baseline.passed || !candidate.passed)
    ) {
      process.exitCode = 1
    }
  }
}
