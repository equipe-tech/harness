import { Effect } from 'effect'

import { memoryBytes, memoryMetric } from './benchmark-memory.ts'

export const round = (value: number) => Math.round(value * 100) / 100

export const quantile = (values: ReadonlyArray<number>, share: number) =>
  values.toSorted((left, right) => left - right)[
    Math.min(values.length - 1, Math.floor(share * values.length))
  ] ?? Number.NaN

export const distribution = (values: ReadonlyArray<number>) => ({
  n: values.length,
  min: round(quantile(values, 0)),
  p50: round(quantile(values, 0.5)),
  p95: round(quantile(values, 0.95)),
})

export const pairedSavings = (before: ReadonlyArray<number>, after: ReadonlyArray<number>) => {
  const saved = after.map((value, i) => {
    const prior = before[i]

    if (prior === undefined) {
      throw new Error('Missing measurement for the pair.')
    }

    return prior - value
  })

  return {
    pairedSavingsMs: distribution(saved),
    wins: saved.filter((delta) => delta > 0).length,
  }
}

export const elapsed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const start = performance.now()

    yield* effect

    return performance.now() - start
  })

export const megabytes = (bytes: number) => round(bytes / 1_048_576)

export const processTime = () => {
  const cpu = process.cpuUsage()
  const start = performance.now()

  return () => {
    const used = process.cpuUsage(cpu)

    return {
      wallMs: performance.now() - start,
      cpuMs: (used.user + used.system) / 1000,
    }
  }
}

export const processUsage = () => {
  const read = processTime()

  return () => {
    const { wallMs, cpuMs } = read()

    return { wallMs: round(wallMs), cpuMs: round(cpuMs) }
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
