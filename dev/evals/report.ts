import { findCase } from './cases.ts'
import type { TrialResult } from './trial-result.ts'

type Finished = {
  readonly source: string
  readonly name: string
  readonly directory: string
  readonly result: TrialResult | undefined
}

const valid = ({ result }: Finished) => (result && result.error === undefined ? [result] : [])

const passed = ({ checks }: TrialResult) => Object.values(checks).every(Boolean)

const mean = (values: ReadonlyArray<number>) =>
  values.length === 0
    ? 0
    : Math.round(values.reduce((sum, value) => sum + value, 0) / values.length)

const failures = (results: ReadonlyArray<TrialResult>, invalid: number) => {
  const counts = new Map<string, number>(invalid > 0 ? [['invalid trials', invalid]] : [])

  for (const { checks } of results) {
    const failed = Object.entries(checks).flatMap(([check, pass]) => (pass ? [] : [check]))

    for (const check of failed) {
      counts.set(check, (counts.get(check) ?? 0) + 1)
    }
  }

  return Array.from(counts, ([check, count]) => `${check} ${count}`).join(', ')
}

const row = (label: string, trials: ReadonlyArray<Finished>) => {
  const results = trials.flatMap(valid)

  return [
    label,
    `${results.filter(passed).length}/${results.length}`,
    String(mean(results.map(({ seconds }) => seconds))),
    String(mean(results.map(({ responses }) => responses))),
    String(mean(results.map(({ outputTokens }) => outputTokens))),
    failures(results, trials.length - results.length),
  ]
}

const table = (rows: ReadonlyArray<ReadonlyArray<string>>) => {
  const widths = rows[0]?.map((_, column) =>
    Math.max(...rows.map((cells) => cells[column]?.length ?? 0)),
  )

  return rows
    .map((cells) => cells.map((cell, column) => cell.padEnd(widths?.[column] ?? 0)).join('  '))
    .map((line) => line.trimEnd())
    .join('\n')
}

export const report = (finished: ReadonlyArray<Finished>) => {
  const sources = Map.groupBy(finished, ({ source }) => source)

  return Array.from(sources, ([source, trials]) => {
    const cases = Map.groupBy(trials, ({ name }) => name)

    const rows = Array.from(cases)
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([name, group]) => row(findCase(name).heldOut ? `${name} (held out)` : name, group))

    return table([
      [source, 'pass', 'seconds', 'responses', 'output', 'failed checks'],
      ...rows,
      row('total', trials),
    ])
  }).join('\n\n')
}
