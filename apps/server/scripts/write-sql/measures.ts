import { mean, percentile, round } from '../agent-loop-turn-metrics.ts'
import type { Record } from './observed-database.ts'

const nanosecondsPerMicrosecond = 1000
const nanosecondsPerMillisecond = 1_000_000

export const makeMeasures = () => {
  const samples = new Map<string, Array<number>>()

  const record: Record = (measure, nanoseconds) => {
    const values = samples.get(measure)

    if (values === undefined) {
      samples.set(measure, [nanoseconds])
    } else {
      values.push(nanoseconds)
    }
  }

  return {
    record,
    summary: () =>
      Object.fromEntries(
        Array.from(samples, ([measure, values]) => [
          measure,
          {
            count: values.length,
            total_ms: round(
              values.reduce((sum, value) => sum + value, 0) / nanosecondsPerMillisecond,
              4,
            ),
            mean_us: round(mean(values) / nanosecondsPerMicrosecond),
            p50_us: round(percentile(values, 0.5) / nanosecondsPerMicrosecond),
            p95_us: round(percentile(values, 0.95) / nanosecondsPerMicrosecond),
            p99_us: round(percentile(values, 0.99) / nanosecondsPerMicrosecond),
            max_us: round(percentile(values, 1) / nanosecondsPerMicrosecond),
          },
        ]),
      ),
  }
}
