import { Effect } from 'effect'

import { memoryBytes, memoryMetric } from './benchmark-memory.ts'

export const round = (value: number) => Math.round(value * 100) / 100

export const distribution = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((left, right) => left - right)

  const at = (share: number) =>
    round(sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))] ?? Number.NaN)

  return { n: sorted.length, min: round(sorted[0] ?? Number.NaN), p50: at(0.5), p95: at(0.95) }
}

export const elapsed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const start = performance.now()

    yield* effect

    return performance.now() - start
  })

export const megabytes = (bytes: number) => round(bytes / 1_048_576)

export const processUsage = () => {
  const cpu = process.cpuUsage()
  const start = performance.now()

  return () => {
    const used = process.cpuUsage(cpu)

    return {
      wallMs: round(performance.now() - start),
      cpuMs: round((used.user + used.system) / 1000),
    }
  }
}

export const retainedMemory = <E, R>(flush: Effect.Effect<unknown, E, R>) =>
  Effect.gen(function* () {
    yield* flush

    Bun.gc(true)

    const { heapUsed, rss, peakRss } = memoryBytes()

    return {
      memoryMetric,
      heapMB: megabytes(heapUsed),
      rssMB: megabytes(rss),
      peakRssMB: megabytes(peakRss),
    }
  })
