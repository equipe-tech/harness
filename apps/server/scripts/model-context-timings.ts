export type Side = 'reference' | 'candidate'

export type Pair<A> = { readonly reference: A; readonly candidate: A }

export type Samples = Map<string, Pair<Array<number>>>

export const pairMap = <A, B>(pair: Pair<A>, map: (value: A, side: Side) => B): Pair<B> => ({
  reference: map(pair.reference, 'reference'),
  candidate: map(pair.candidate, 'candidate'),
})

export const addSample = (samples: Samples, name: string, side: Side, milliseconds: number) => {
  const pair = samples.get(name) ?? { reference: [], candidate: [] }

  pair[side].push(milliseconds)

  samples.set(name, pair)
}

export const mergeSamples = (into: Samples, from: Samples) => {
  for (const [name, pair] of from) {
    for (const side of ['reference', 'candidate'] as const) {
      for (const value of pair[side]) {
        addSample(into, name, side, value)
      }
    }
  }
}

const rounded = (milliseconds: number) => Math.round(milliseconds * 1000) / 1000

const total = (values: ReadonlyArray<number>) => values.reduce((sum, value) => sum + value, 0)

const median = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)

  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

const sideSummary = (values: ReadonlyArray<number>) => ({
  calls: values.length,
  medianMs: rounded(median(values)),
  totalMs: rounded(total(values)),
})

export const summarizeSamples = (samples: Samples, last?: Samples) =>
  Object.fromEntries(
    Array.from(samples, ([name, { reference, candidate }]) => {
      const final = last?.get(name)
      const referenceTotal = total(reference)

      return [
        name,
        {
          reference: sideSummary(reference),
          candidate: sideSummary(candidate),
          ratio:
            referenceTotal > 0 ? Math.round((total(candidate) / referenceTotal) * 100) / 100 : null,
          ...(final && {
            lastPointMs: {
              reference: rounded(total(final.reference)),
              candidate: rounded(total(final.candidate)),
            },
          }),
        },
      ]
    }),
  )
