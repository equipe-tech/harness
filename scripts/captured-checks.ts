import { printRun, readRun, spawnMeasured } from './ci/test-run.ts'
import type { RunReport, TestRun } from './ci/test-run.ts'
import { waitingMessage } from './ci/test-slot.ts'
import { saveSample, takeSampleDirectory } from './ci/validation-sample.ts'

type CheckResult = {
  readonly label: string
  readonly exitCode: number
  readonly output: string
}

const readShowingWaits = async (stream: ReadableStream<Uint8Array<ArrayBuffer>>) => {
  const decoder = new TextDecoder()
  let output = ''

  for await (const chunk of stream) {
    const text = decoder.decode(chunk, { stream: true })

    output += text

    if (text.includes(waitingMessage)) {
      console.log(waitingMessage)
    }
  }

  return output
}

export const runCheck = async (
  label: string,
  command: ReadonlyArray<string>,
  options: {
    readonly env: Readonly<Record<string, string | undefined>>
    readonly cwd?: string
    readonly metrics?: TestRun
    readonly capture?: (message: unknown) => void
  },
): Promise<CheckResult> => {
  const { metrics, capture, ...spawnOptions } = options
  const closed = Promise.withResolvers<void>()

  const channel =
    capture && !process.env.CI
      ? { ipc: capture, onDisconnect: closed.resolve, env: { ...options.env, VALIDATION_IPC: '1' } }
      : undefined

  const { child, exited } = spawnMeasured(
    () =>
      Bun.spawn([...command], {
        ...spawnOptions,
        ...channel,
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    metrics,
  )

  const [stdout, stderr, exitCode] = await Promise.all([
    readShowingWaits(child.stdout),
    new Response(child.stderr).text(),
    exited,
    channel === undefined ? undefined : closed.promise,
  ])

  return { label, exitCode, output: `${stdout}${stderr}` }
}

export const passed = (results: ReadonlyArray<CheckResult>) =>
  results.every(({ exitCode }) => exitCode === 0)

export const reportChecks = (results: ReadonlyArray<CheckResult>) => {
  for (const { label, exitCode, output } of results) {
    console.log(`${exitCode === 0 ? 'ok  ' : 'FAIL'} ${label}`)

    if (exitCode !== 0 && output.length > 0) {
      console.log(output.trimEnd())
    }
  }

  return passed(results)
}

export type Stage = 'scan' | 'verify' | 'core' | 'browser'

type Step = {
  readonly name: Stage
  readonly offsetMs: number
  readonly totalMs: number
  readonly exit: number | null
  readonly report: RunReport | null
}

export type CommandSample = Omit<ReturnType<Validation['summary']>, 'stages'> & {
  readonly stages: ReadonlyArray<Step>
}

const coveredMs = (steps: ReadonlyArray<Step>) => {
  let end = 0
  let elapsed = 0

  for (const step of steps.toSorted((a, b) => a.offsetMs - b.offsetMs)) {
    const stop = step.offsetMs + step.totalMs

    elapsed += Math.max(0, stop - Math.max(end, step.offsetMs))

    end = Math.max(end, stop)
  }

  return elapsed
}

export class Validation {
  private readonly start: number
  private readonly steps: Array<Step> = []
  reuse: 'tree-hit' | 'tree-absent' | 'tree-changed' | 'tree-invalid' | 'no-cache' | undefined

  constructor(
    readonly source: 'pre-push' | 'check:changed',
    readonly now = () => performance.now(),
  ) {
    this.start = now()
  }

  private elapsed() {
    return Math.round(this.now()) - Math.round(this.start)
  }

  async stage(name: Stage, run: (capture: (message: unknown) => void) => Promise<CheckResult>) {
    const offsetMs = this.elapsed()
    let report: RunReport | null = null
    let exit: number | null = null

    const capture = (message: unknown) => {
      const value = readRun(message)

      if (value && (value.kind === 'verify' ? 'verify' : value.suite) === name) {
        report ??= value
      }
    }

    try {
      const result = await run(capture)

      exit = result.exitCode

      return result
    } finally {
      this.steps.push({ name, offsetMs, totalMs: this.elapsed() - offsetMs, exit, report })

      if (report !== null) {
        printRun(this.source, report)
      }
    }
  }

  summary(outcome: 'passed' | 'failed' | 'error') {
    const totalMs = this.elapsed()

    return {
      source: this.source,
      reuse: this.reuse,
      outcome,
      totalMs,
      residualMs: totalMs - coveredMs(this.steps),
      stages: this.steps.map(({ report, ...step }) => ({ ...step, reported: report !== null })),
    }
  }

  async run(checks: () => Promise<boolean>) {
    const directory = takeSampleDirectory()
    let outcome: 'passed' | 'failed' | 'error' = 'error'

    try {
      outcome = (await checks()) ? 'passed' : 'failed'
    } finally {
      if (!process.env.CI) {
        const summary = this.summary(outcome)

        console.error('validation-run ' + JSON.stringify(summary))

        saveSample(directory, this.start, { ...summary, stages: this.steps })
      }
    }

    if (outcome === 'failed') {
      process.exit(1)
    }
  }
}
