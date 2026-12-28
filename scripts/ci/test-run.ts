import { Option, Schema } from 'effect'

import { saveSample, takeSampleDirectory } from './validation-sample.ts'

const count = Schema.NullOr(Schema.Natural)

const timing = {
  outcome: Schema.Literals(['passed', 'failed', 'skipped', 'error']),
  totalMs: Schema.Natural,
  residualMs: Schema.Natural,
  exit: Schema.NullOr(Schema.Int),
}

const TestReport = Schema.Struct({
  kind: Schema.Literal('test'),
  suite: Schema.Literals(['all', 'core', 'browser', 'direct']),
  reuse: Schema.Literals([
    'checked',
    'empty',
    'fresh',
    'ci',
    'unavailable',
    'discovery',
    'arguments',
    'shard',
    'tree-absent',
    'tree-changed',
    'tree-invalid',
    'no-cache',
  ]),
  selected: count,
  reused: count,
  pending: count,
  misses: Schema.optionalKey(
    Schema.Struct({ absent: Schema.Natural, stale: Schema.Natural, unknown: Schema.Natural }),
  ),
  slot: Schema.Literals(['none', 'free', 'waited', 'timeout', 'error']),
  waitMs: Schema.Natural,
  testMs: count,
  ...timing,
})

const VerifyReport = Schema.Struct({
  kind: Schema.Literal('verify'),
  reuse: Schema.Literals(['hit', 'miss', 'fresh', 'unavailable']),
  verifyMs: count,
  ...timing,
})

type Summary = typeof TestReport.Type

type Selection = Pick<Summary, 'reuse' | 'selected' | 'reused' | 'pending' | 'misses'>

export type RunReport = Summary | typeof VerifyReport.Type

const decode = Schema.decodeUnknownOption(Schema.Union([TestReport, VerifyReport]))

export const readRun = (value: unknown) => Option.getOrUndefined(decode(value))

export const printRun = (
  source: 'standalone' | 'pre-push' | 'check:changed',
  report: RunReport,
) => {
  if (!process.env.CI) {
    const boundary = source === 'standalone' && report.exit !== null ? '\n' : ''

    console.error(`${boundary}${report.kind}-run ${JSON.stringify({ source, ...report })}`)
  }
}

abstract class ProcessRun {
  readonly start: number
  childMs: number | null = null
  exit: number | null = null

  constructor(readonly now = () => performance.now()) {
    this.start = now()
  }

  private outcome(completed: boolean): Summary['outcome'] {
    if (!completed) {
      return 'error'
    }

    if (this.exit === null) {
      return 'skipped'
    }

    return this.exit === 0 ? 'passed' : 'failed'
  }

  protected timing(completed: boolean, waitMs = 0) {
    const totalMs = Math.round(this.now()) - Math.round(this.start)

    return {
      outcome: this.outcome(completed),
      totalMs,
      residualMs: totalMs - waitMs - (this.childMs ?? 0),
      exit: this.exit,
    }
  }

  abstract summary(completed: boolean): RunReport
}

export class TestRun extends ProcessRun {
  selection: Selection = { reuse: 'unavailable', selected: null, reused: null, pending: null }
  slot: Summary['slot'] = 'none'
  waitMs = 0

  constructor(
    readonly suite: Summary['suite'],
    now?: () => number,
  ) {
    super(now)
  }

  bypass(reuse: Exclude<Summary['reuse'], 'checked' | 'discovery'>, selected: number | null) {
    this.selection = { reuse, selected, reused: 0, pending: selected }
  }

  override summary(completed: boolean): Summary {
    return {
      kind: 'test',
      suite: this.suite,
      ...this.selection,
      slot: this.slot,
      waitMs: this.waitMs,
      testMs: this.childMs,
      ...this.timing(completed, this.waitMs),
    }
  }
}

export class VerifyRun extends ProcessRun {
  reuse: typeof VerifyReport.Type.reuse = 'unavailable'

  override summary(completed: boolean): typeof VerifyReport.Type {
    return {
      kind: 'verify',
      reuse: this.reuse,
      verifyMs: this.childMs,
      ...this.timing(completed),
    }
  }
}

const destination = (start: number) => {
  const directory = takeSampleDirectory()
  const parent = process.env.VALIDATION_IPC === '1' && process.send !== undefined

  Reflect.deleteProperty(process.env, 'VALIDATION_IPC')

  return (report: RunReport) => {
    if (parent) {
      process.send?.(report)

      return
    }

    printRun('standalone', report)

    saveSample(directory, start, { source: 'standalone', ...report })
  }
}

export const runReported = async <A>(
  metrics: ProcessRun,
  run: () => Promise<A>,
  report = destination(metrics.start),
): Promise<A> => {
  let completed = false

  try {
    const result = await run()

    completed = true

    return result
  } finally {
    if (!process.env.CI) {
      try {
        report(metrics.summary(completed))
      } catch {
        console.warn('Could not report the validation result.')
      }
    }
  }
}

export const spawnMeasured = <Child extends { readonly exited: Promise<number> }>(
  spawn: () => Child,
  metrics?: ProcessRun,
) => {
  const start = metrics?.now()
  const child = spawn()

  const exited =
    metrics === undefined || start === undefined
      ? child.exited
      : child.exited.then((code) => {
          metrics.childMs = Math.round(metrics.now()) - Math.round(start)
          metrics.exit = code

          return code
        })

  return { child, exited }
}
